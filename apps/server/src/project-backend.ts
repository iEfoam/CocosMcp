import { CocosApplication, type ProjectRegistry } from '../../../packages/application/src/index.js';
import { RuntimeGateway } from '../../../packages/application/src/runtime-gateway.js';
import { BuildJobs } from '../../../packages/native-adapters/src/build.js';
import type { CapabilityCatalog } from '../../../packages/capability-catalog/src/index.js';
import { CocosMcpServer } from './mcp.js';

interface BackendOptions { runtime?: boolean; allowProjectCode?: boolean; allTools?: boolean }

/** 工程执行状态与 MCP 连接分开；构建历史、写入队列和运行时网关随工程后台存续。 */
export class ProjectBackend {
  private readonly builds = new BuildJobs();
  private gateway: RuntimeGateway | undefined;
  private factory: CocosMcpServer | undefined;

  constructor(private readonly projects: ProjectRegistry, private readonly catalog?: CapabilityCatalog) {}

  async start(options: BackendOptions): Promise<CocosMcpServer> {
    // 获得工程租约后立即恢复构建占用，避免新的构建误用历史任务仍在占用的账号目录。
    for (const row of this.projects.list().rows) await this.builds.list(row.projectId, row.projectPath);
    if (options.runtime !== false) {
      this.gateway = new RuntimeGateway(this.projects);
      console.error(`[CocosMCP] Development runtime gateway: 127.0.0.1:${await this.gateway.start()}`);
    }
    const application = new CocosApplication(this.projects, this.catalog, undefined, options.allowProjectCode ?? false, this.gateway);
    return this.factory = new CocosMcpServer(application, this.gateway, this.builds, options.allTools ?? false);
  }

  active(): number { return this.factory?.active() ?? 0; }
  busy(): boolean { return Boolean(this.active() || this.builds.active() || this.gateway?.active()); }

  async close(): Promise<void> {
    const results = await Promise.allSettled([this.gateway?.close(), this.builds.close()]);
    const failure = results.find(row => row.status === 'rejected');
    if (failure) throw failure.reason;
  }
}
