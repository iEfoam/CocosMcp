import type { ProjectRegistry } from '../../../packages/application/src/registry.js';
import { ServiceConnections, type ServiceLease, type ServiceClientControl } from '../../../packages/application/src/service-connections.js';
import { CocosError } from '../../../packages/contracts/src/index.js';
import { ProjectBackend } from './project-backend.js';
import { McpTransport } from './transport.js';

interface ServiceOptions {
  transport: 'stdio' | 'http'; owner: 'client' | 'extension'; port?: number; tokenFile?: string;
  runtime?: boolean; allowProjectCode?: boolean; allTools?: boolean;
  sharedControl?: ServiceClientControl;
}

/** CLI、离线 stdio 和面板共享同一启动/退出流程，服务归属不随面板打开关闭变化。 */
export class ServiceHost {
  private readonly transport = new McpTransport();
  private readonly backend: ProjectBackend;
  private readonly leases: ServiceLease[] = [];
  private closing: Promise<void> | undefined;
  private starting: Promise<string | null> | undefined;
  private cleaning: Promise<void> | undefined;
  constructor(private readonly projects: ProjectRegistry) { this.backend = new ProjectBackend(projects); }
  start(options: ServiceOptions): Promise<string | null> {
    if (this.starting) return this.starting;
    if (this.closing) return Promise.reject(new CocosError('RESOURCE_BUSY', 'MCP service is closing'));
    this.starting = this.launch(options);
    return this.starting;
  }
  private async launch(options: ServiceOptions): Promise<string | null> {
    if (Number(process.versions.node.split('.')[0]) < 24) throw new Error('MCP 服务需要 Node.js 24 或更高版本');
    const connections = this.projects.list().rows.map(row => new ServiceConnections(this.projects.paths(row.projectId)));
    if (!connections.length) throw new CocosError('INVALID_ARGUMENT', 'Missing project');
    if (options.sharedControl && (connections.length !== 1 || options.transport !== 'http' || options.owner !== 'client' || options.port !== undefined)) throw new CocosError('INVALID_ARGUMENT', 'Shared workers require exactly one project and a dynamically allocated HTTP endpoint');
    try {
      for (const connection of [...connections].sort((a, b) => a.projectId.localeCompare(b.projectId))) {
        this.leases.push(await connection.claim(options.transport, options.owner, connection === connections[0] ? options.tokenFile : undefined, options.sharedControl));
      }
      const factory = await this.backend.start(options);
      let endpoint: string | null = null;
      if (options.transport === 'http') {
        // 共享后端地址由身份描述发现，不能覆盖用户为独立 HTTP 接入保存的端口。
        const saved = options.sharedControl ? [] : [...new Set((await Promise.all(connections.map(connection => connection.port()))).filter(port => port > 0))];
        if (options.port === undefined && saved.length > 1) throw new CocosError('OPERATION_CONFLICT', 'Projects have different saved HTTP ports; start them separately or choose --port explicitly');
        const requested = options.port ?? saved[0] ?? 0;
        let port: number;
        try { port = await this.transport.startHttp(factory, requested, this.leases.map(lease => lease.token()), options.sharedControl); }
        catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'EADDRINUSE') throw new CocosError('RESOURCE_BUSY', `MCP 端口 ${requested} 已被占用；请释放端口或显式修改连接配置，不会自动切换端口`);
          throw error;
        }
        endpoint = `http://127.0.0.1:${port}/mcp`;
        if (!options.sharedControl) for (const connection of connections) await connection.savePort(port);
      }
      for (const lease of this.leases) await lease.publish(endpoint);
      if (options.transport === 'stdio') { this.transport.startStdio(factory); process.stdin.once('end', () => { void this.close().catch(error => console.error(error)); }); }
      return endpoint;
    } catch (error) { await this.cleanup(); throw error; }
  }
  close(): Promise<void> {
    if (this.closing) return this.closing;
    this.closing = (async () => {
      // 等待启动收尾，避免退出信号发生在网关赋值前而遗漏后来创建的资源。
      await this.starting?.catch(() => {});
      await this.cleanup();
    })();
    return this.closing;
  }
  busy(): boolean { return this.backend.busy(); }
  private cleanup(): Promise<void> {
    return this.cleaning ??= this.releaseResources();
  }
  private async releaseResources(): Promise<void> {
    const results = await Promise.allSettled([this.transport.close(), this.backend.close()]);
    const released = await Promise.allSettled(this.leases.map(lease => lease.close()));
    const failure = [...results, ...released].find(row => row.status === 'rejected');
    if (failure?.status === 'rejected') throw failure.reason;
  }
}
