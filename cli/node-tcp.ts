// SPDX-License-Identifier: GPL-3.0-or-later
/**
 * A TCP connection in the shape of the browser's Web Serial port, for `--port
 * tcp://host:port`: a serial line an emulator (QEMU's socket chardev) or a network
 * serial server offers. Speed and framing are the far end's business, so open() only
 * connects.
 */
import { connect, type Socket } from 'node:net';

/** The host and port of a `tcp://host:port` address, or null when `port` is not one. */
export function tcpAddress(port: string): { host: string; port: number } | null {
  const found = /^tcp:\/\/(\[[^\]]+\]|[^:/]+):(\d{1,5})\/?$/.exec(port);
  if (!found) return null;
  const number = Number(found[2]);
  if (number < 1 || number > 65535) return null;
  return { host: found[1].replace(/^\[|\]$/g, ''), port: number };
}

/** Web Serial's SerialPort over a TCP connection. Cast it to `SerialPort` to hand it to a flasher. */
export class NodeTcpPort {
  private socket: Socket | null = null;
  private stream: ReadableStream<Uint8Array> | null = null;
  private sink: WritableStream<Uint8Array> | null = null;
  private controller: ReadableStreamDefaultController<Uint8Array> | null = null;
  /** What arrived while no stream was there to take it. */
  private pending: Uint8Array[] = [];

  /** A closed port for `address` ("tcp://127.0.0.1:4000"); `path` names it in messages. */
  constructor(readonly path: string) {
    if (!tcpAddress(path)) throw new TypeError(`not a tcp://host:port address: ${path}`);
  }

  /** SerialPort.readable; null while closed. A cancelled stream is replaced by a fresh one. */
  get readable(): ReadableStream<Uint8Array> | null {
    if (!this.socket) return null;
    this.stream ??= new ReadableStream<Uint8Array>({
      start: (controller) => {
        this.controller = controller;
        for (const bytes of this.pending.splice(0)) controller.enqueue(bytes);
      },
      cancel: () => {
        this.controller = null;
        this.stream = null;
      },
    });
    return this.stream;
  }

  /** SerialPort.writable; null while closed. */
  get writable(): WritableStream<Uint8Array> | null {
    const socket = this.socket;
    if (!socket) return null;
    this.sink ??= new WritableStream<Uint8Array>({
      write: (chunk) =>
        new Promise<void>((resolve, reject) =>
          socket.write(Buffer.from(chunk), (error) => (error ? reject(error) : resolve())),
        ),
    });
    return this.sink;
  }

  /** SerialPort.open(): connects. The speed is the far end's. */
  async open(_options: SerialOptions): Promise<void> {
    if (this.socket) throw new DOMException('The port is already open.', 'InvalidStateError');
    const { host, port } = tcpAddress(this.path)!;
    const socket = connect({ host, port, noDelay: true });
    socket.on('data', (data: Buffer) => {
      const bytes = Uint8Array.from(data);
      if (this.controller) this.controller.enqueue(bytes);
      else this.pending.push(bytes);
    });
    await new Promise<void>((resolve, reject) => {
      socket.once('connect', resolve);
      socket.once('error', reject);
    });
    socket.on('error', (error) => this.controller?.error(error));
    socket.on('close', () => this.ended());
    this.socket = socket;
  }

  /** Forgets the connection and ends its streams. */
  private ended(): void {
    try {
      this.controller?.close();
    } catch {
      // Already closed or failed.
    }
    this.controller = null;
    this.stream = null;
    this.sink = null;
    this.pending = [];
    this.socket = null;
  }

  /** SerialPort.close(); like Chrome, refuses while a reader or writer holds a lock. */
  async close(): Promise<void> {
    const socket = this.socket;
    if (!socket) throw new DOMException('The port is already closed.', 'InvalidStateError');
    if (this.stream?.locked) throw new TypeError('Cannot cancel a locked stream');
    if (this.sink?.locked) throw new TypeError('Cannot abort a locked stream');
    this.ended();
    await new Promise<void>((resolve) => socket.end(resolve));
    socket.destroy();
  }

  /** SerialPort.setSignals(): a TCP line has none; DTR and RTS are ignored, a break cannot be sent. */
  async setSignals(signals: SerialOutputSignals): Promise<void> {
    if (!this.socket) throw new DOMException('The port is closed.', 'InvalidStateError');
    if (signals.break) throw new DOMException('A TCP line cannot hold a break.', 'NotSupportedError');
  }

  /** SerialPort.getInfo(); nothing is known. */
  getInfo(): SerialPortInfo {
    return {};
  }
}
