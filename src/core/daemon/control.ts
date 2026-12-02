import net from 'node:net';
import { verifiedDaemonProcess } from '../../cli/utils/daemon-process.js';

export async function waitForProcessExit(pid: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ESRCH') return true;
      if ((error as NodeJS.ErrnoException).code !== 'EPERM') throw error;
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ESRCH';
  }
}

interface DaemonStatus {
  ok: boolean;
  pid: number;
  version: string;
  group: string;
  clientCount?: number;
}

export async function requestDaemonControl(
  socketPath: string,
  request: Record<string, unknown>,
  timeoutMs: number
): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(socketPath);
    const timer = setTimeout(
      () => socket.destroy(new Error('Daemon control timed out')),
      timeoutMs
    );
    let buffer = '';
    socket.once('connect', () => socket.write(JSON.stringify(request) + '\n'));
    socket.on('data', (data: Buffer) => {
      buffer += data.toString('utf8');
      if (buffer.length > 8192) {
        socket.destroy(new Error('Daemon control response is too large'));
        return;
      }
      const newline = buffer.indexOf('\n');
      if (newline < 0) return;
      try {
        resolve(JSON.parse(buffer.slice(0, newline)));
      } catch (error) {
        reject(error);
      } finally {
        clearTimeout(timer);
        socket.destroy();
      }
    });
    socket.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    socket.once('close', () => {
      clearTimeout(timer);
      reject(new Error('Daemon closed the control connection'));
    });
  });
}

export async function readDaemonStatus(socketPath: string, group?: string): Promise<DaemonStatus> {
  const status = (await requestDaemonControl(
    socketPath,
    { action: 'status', workspaceId: group },
    1000
  )) as DaemonStatus | null;
  if (
    !status?.ok ||
    !Number.isSafeInteger(status.pid) ||
    status.pid <= 0 ||
    typeof status.version !== 'string' ||
    typeof status.group !== 'string' ||
    (status.clientCount !== undefined &&
      (!Number.isSafeInteger(status.clientCount) || status.clientCount < 0))
  )
    throw new Error('Invalid daemon status response');
  return status;
}

/** Recheck process identity before each signal, including escalation. */
export async function terminateVerifiedDaemon(pid: number): Promise<void> {
  const signal = (value: NodeJS.Signals) => {
    if (!verifiedDaemonProcess(pid))
      throw new Error(
        `Cannot verify ContextOS daemon PID ${pid}; stop it manually before retrying.`
      );
    try {
      process.kill(pid, value);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
    }
  };
  signal('SIGTERM');
  if (!(await waitForProcessExit(pid, 3000))) {
    signal('SIGKILL');
    if (!(await waitForProcessExit(pid, 3000)))
      throw new Error(`Previous ContextOS daemon (PID ${pid}) did not exit.`);
  }
}
