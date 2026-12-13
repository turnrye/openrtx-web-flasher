// SPDX-License-Identifier: GPL-3.0-or-later
import { createServer, type Server, type Socket } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { flashId5100Main } from '../src/flash/id5100.ts';
import { quietContext } from '../src/flash/types.ts';
import { simMainImage, simStock, SimId5100Main } from '../src/sim/id5100.ts';
import { nodeEnv } from './node-env.ts';
import { NodeTcpPort, tcpAddress } from './node-tcp.ts';
import { fakeIo } from './test-support.ts';

let server: Server | null = null;

afterEach(() => {
  server?.close();
  server = null;
});

/**
 * A TCP server whose every connection is wired to the simulated radio `sim`, as QEMU's
 * socket chardev is to the emulated CPU's serial port. Resolves to its port number.
 */
async function serve(sim: SimId5100Main): Promise<number> {
  server = createServer((socket: Socket) => {
    void (async () => {
      await sim.open({ baudRate: 38400 });
      const reader = sim.readable!.getReader();
      const writer = sim.writable!.getWriter();
      socket.on('error', () => {});
      socket.on('data', (data: Buffer) => void writer.write(Uint8Array.from(data)));
      socket.on('close', () => {
        void reader.cancel().then(() => {
          reader.releaseLock();
          writer.releaseLock();
          return sim.close();
        });
      });
      for (let r = await reader.read(); !r.done; r = await reader.read()) socket.write(r.value);
    })();
  });
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  return typeof address === 'object' && address ? address.port : 0;
}

describe('a TCP connection as a Web Serial port', () => {
  it('reads tcp:// addresses and nothing else', () => {
    expect(tcpAddress('tcp://127.0.0.1:4000')).toEqual({ host: '127.0.0.1', port: 4000 });
    expect(tcpAddress('tcp://[::1]:4000')).toEqual({ host: '::1', port: 4000 });
    expect(tcpAddress('/dev/ttyUSB0')).toBeNull();
    expect(tcpAddress('tcp://host:99999')).toBeNull();
  });

  it('carries the ID-5100 flasher to a radio at the far end', async () => {
    const stock = simStock();
    const sim = new SimId5100Main(stock);
    const port = await serve(sim);
    const image = simMainImage(5);
    const web = nodeEnv({} as never, fakeIo(), `tcp://127.0.0.1:${port}`);
    const device = await web.serial({} as never, 'flash');
    expect(device).toBeInstanceOf(NodeTcpPort);
    await flashId5100Main(device, image, stock, quietContext(), { random: () => 7, frameTimeoutMs: 2000 });
    expect(sim.errors).toEqual([]);
    expect(Array.from(sim.flash)).toEqual(Array.from(image));
    expect(device.readable).toBeNull();
  });

  it('cannot hold a break', async () => {
    const port = await serve(new SimId5100Main(simStock()));
    const device = new NodeTcpPort(`tcp://127.0.0.1:${port}`);
    await device.open({ baudRate: 38400 });
    await device.setSignals({ dataTerminalReady: true, break: false });
    await expect(device.setSignals({ break: true })).rejects.toThrow('cannot hold a break');
    await device.close();
  });

  it('says so when nothing listens', async () => {
    const port = new NodeTcpPort('tcp://127.0.0.1:1');
    await expect(port.open({ baudRate: 38400 })).rejects.toThrow();
    await expect(port.close()).rejects.toThrow('already closed');
  });
});
