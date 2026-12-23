import { realpathSync } from 'node:fs';
import { createRequire } from 'node:module';

export const name = 'meridian-memory-session-data';

// dsh 0.3 requires sessionData before the agent loop (and tools) can start.
// Use the CLI's own session types, never modules from the prompt workspace.
export function apply(ctx) {
  const fromDsh = createRequire(realpathSync(process.argv[1]));
  try {
    fromDsh.resolve('@deepseek-ai/dsh-session-data');
  } catch (err) {
    if (err?.code === 'MODULE_NOT_FOUND') return; // dsh 0.2 has no sessionData service.
    throw err;
  }

  const { ArraySessionData, SessionDataService } = fromDsh('@deepseek-ai/dsh-session-data');
  const { checkSessionLog } = fromDsh('@deepseek-ai/dsh-session');
  class MemorySessionDataService extends SessionDataService {
    async createData(header, { seed, inheritedEventCount }) {
      const log = checkSessionLog(header.id, header, seed, inheritedEventCount, 'snapshot');
      return new ArraySessionData(log, this);
    }

    async open() {
      throw new Error('Meridian does not reopen stored sessions');
    }
  }
  ctx.plugin(MemorySessionDataService);
}
