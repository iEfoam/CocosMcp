import { InMemoryTransport, type Transport } from '@modelcontextprotocol/server';
import type { CapabilityCatalog } from '../../../packages/capability-catalog/src/index.js';
import { ProjectRegistry } from '../../../packages/application/src/registry.js';
import type { ProjectPaths } from '../../../packages/application/src/paths.js';
import type { ClientPolicy } from '../../../packages/application/src/client-policy.js';
import { ServiceConnections, type ServiceDescriptor, type ServiceLease } from '../../../packages/application/src/service-connections.js';
import { CocosError } from '../../../packages/contracts/src/index.js';
import type { CocosMcpServer } from './mcp.js';
import { ProjectBackend } from './project-backend.js';

interface HostedProject {
  backend: ProjectBackend; factory: CocosMcpServer; lease: ServiceLease;
  clients: number; idleMs: number; idleTimer?: NodeJS.Timeout; stopping?: Promise<void>;
}
interface HostedConnection { descriptor: ServiceDescriptor; transport: Transport; release: () => void }

/** 统一 HTTP 服务独占工程后台；每个会话使用独立 MCP 协议连接，共用同工程的执行状态。 */
export class EmbeddedProjectBackends {
  private readonly projects = new Map<string, Promise<HostedProject>>();
  private closing = false;

  async connect(paths: ProjectPaths, connections: ServiceConnections, catalog: CapabilityCatalog, policy: ClientPolicy): Promise<HostedConnection> {
    if (this.closing) throw new CocosError('RESOURCE_BUSY', 'Unified HTTP service is closing');
    let task = this.projects.get(connections.projectId);
    if (!task) {
      if (!policy.autoStartBackend) throw new CocosError('CONTEXT_UNAVAILABLE', 'No embedded backend is running and autoStartBackend is disabled');
      task = this.start(paths, connections, catalog, policy);
      this.projects.set(connections.projectId, task);
    }
    let row: HostedProject;
    try { row = await task; }
    catch (error) { if (this.projects.get(connections.projectId) === task) this.projects.delete(connections.projectId); throw error; }
    if (this.closing) throw new CocosError('RESOURCE_BUSY', 'Unified HTTP service is closing');
    if (row.stopping) {
      await row.stopping;
      return this.connect(paths, connections, catalog, policy);
    }
    const descriptor = row.lease.snapshot();
    if (descriptor.projectPath !== paths.root) throw new CocosError('VERIFICATION_FAILED', 'Embedded backend does not match the authorized project');
    clearTimeout(row.idleTimer);
    row.clients++;
    let released = false;
    const release = (): void => {
      if (released) return;
      released = true;
      row.clients--;
      if (!this.closing && !row.clients) this.scheduleIdleRelease(row, task);
    };
    const [transport, serverTransport] = InMemoryTransport.createLinkedPair();
    try {
      await row.factory.create().connect(serverTransport);
      return { descriptor, transport, release };
    } catch (error) {
      try { await transport.close(); } finally { release(); }
      throw error;
    }
  }

  private async start(paths: ProjectPaths, connections: ServiceConnections, catalog: CapabilityCatalog, policy: ClientPolicy): Promise<HostedProject> {
    const lease = await connections.claimEmbedded();
    const projects = new ProjectRegistry(), backend = new ProjectBackend(projects, catalog);
    try {
      const project = await projects.add(paths.root);
      if (project.projectId !== connections.projectId || project.projectPath !== paths.root) {
        throw new CocosError('VERIFICATION_FAILED', 'Project identity changed while acquiring its embedded backend');
      }
      const factory = await backend.start({ allowProjectCode: policy.allowProjectCode });
      await lease.publish(null);
      return { backend, factory, lease, clients: 0, idleMs: policy.idleExitSeconds * 1000 };
    } catch (error) {
      try { await backend.close(); } finally { await lease.close(); }
      throw error;
    }
  }

  private scheduleIdleRelease(row: HostedProject, task: Promise<HostedProject>): void {
    const { projectId } = row.lease.snapshot();
    row.idleTimer = setTimeout(() => {
      if (this.closing || row.clients || this.projects.get(projectId) !== task) return;
      // 活跃构建、运行时和执行中的操作继续持有工程锁，聊天断开只释放自己的连接。
      if (row.backend.busy()) { this.scheduleIdleRelease(row, task); return; }
      void this.stop(row).finally(() => {
        if (this.projects.get(projectId) === task) this.projects.delete(projectId);
      }).catch(error => console.error('[CocosMCP embedded project shutdown]', String(error)));
    }, row.idleMs);
    row.idleTimer.unref();
  }

  async close(): Promise<void> {
    this.closing = true;
    const started = await Promise.allSettled(this.projects.values());
    const closed = await Promise.allSettled(started.flatMap(row => row.status === 'fulfilled' ? [this.stop(row.value)] : []));
    this.projects.clear();
    const failure = closed.find(row => row.status === 'rejected');
    if (failure) throw failure.reason;
  }

  private stop(row: HostedProject): Promise<void> {
    clearTimeout(row.idleTimer);
    return row.stopping ??= this.releaseProject(row);
  }

  private async releaseProject(row: HostedProject): Promise<void> {
    // SDK 会话已经关闭，等待写入结果和恢复记录落盘，再停止构建子进程并释放工程锁。
    while (row.backend.active()) await new Promise(resolve => setTimeout(resolve, 20));
    try { await row.backend.close(); } finally { await row.lease.close(); }
  }
}
