import { createServer, type Server } from 'node:http';

export type FakeOllamaMode =
  'ok' | 'bad_json' | 'model_missing' | 'oom' | 'hang' | 'crash_mid_stream' | 'slow';

export interface RecordedOllamaCall {
  method: string;
  path: string;
  body: unknown;
}

export class FakeOllamaServer {
  private server?: Server;
  public port = 0;
  public baseUrl = '';
  public mode: FakeOllamaMode = 'ok';
  public slowMs = 30;
  public modelName = 'qwen3.5:9b';
  public calls: RecordedOllamaCall[] = [];
  private candidateSeq = 0;
  private readonly pendingHangSockets = new Set<{ destroy: () => void }>();

  reset(): void {
    this.mode = 'ok';
    this.slowMs = 30;
    this.calls = [];
    this.candidateSeq = 0;
  }

  async start(): Promise<string> {
    this.server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        let parsed: Record<string, unknown> | undefined;
        try {
          parsed = raw ? (JSON.parse(raw) as Record<string, unknown>) : undefined;
        } catch {
          parsed = undefined;
        }
        const path = (req.url ?? '/').split('?')[0]!;
        this.calls.push({ method: req.method ?? 'GET', path, body: parsed });

        if (req.method === 'GET' && path === '/api/version') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ version: '0.5.7' }));
          return;
        }
        if (req.method === 'GET' && path === '/api/tags') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              models: [{ name: this.modelName, model: this.modelName, size: 4_000_000_000 }],
            }),
          );
          return;
        }
        if (req.method === 'GET' && path === '/api/ps') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ models: [] }));
          return;
        }
        if (req.method === 'POST' && path === '/api/generate') {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ model: this.modelName, response: '', done: true }));
          return;
        }
        if (req.method === 'POST' && path === '/api/chat') {
          void this.handleChat(parsed ?? {}, req, res);
          return;
        }
        res.writeHead(404);
        res.end(JSON.stringify({ error: 'not found' }));
      });
    });

    await new Promise<void>((resolve) => {
      this.server!.listen(0, '127.0.0.1', () => {
        const addr = this.server!.address() as { port: number };
        this.port = addr.port;
        this.baseUrl = `http://127.0.0.1:${this.port}`;
        resolve();
      });
    });
    return this.baseUrl;
  }

  private handleChat(
    body: Record<string, unknown>,
    req: import('node:http').IncomingMessage,
    res: import('node:http').ServerResponse,
  ): void {
    const mode = this.mode;
    if (mode === 'hang') {
      const sock = req.socket;
      this.pendingHangSockets.add(sock);
      req.on('close', () => this.pendingHangSockets.delete(sock));
      return;
    }
    if (mode === 'crash_mid_stream') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.write('{"model":"qwen3.5:9b","message":{"role":"assistant","content":"{\\"partial\\":');
      req.socket.destroy();
      return;
    }
    if (mode === 'model_missing') {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({ error: `model '${this.modelName}' not found, try pulling it first` }),
      );
      return;
    }
    if (mode === 'oom') {
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          error: 'model requires more system memory (12.4 GiB) than is available (8.0 GiB)',
        }),
      );
      return;
    }

    const sendOk = () => {
      if (mode === 'bad_json') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            model: this.modelName,
            message: { role: 'assistant', content: 'this is definitely not JSON {{{' },
            done: true,
            prompt_eval_count: 42,
            eval_count: 15,
          }),
        );
        return;
      }

      const content = this.buildStructuredReply(body);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          model: this.modelName,
          message: { role: 'assistant', content: JSON.stringify(content) },
          done: true,
          prompt_eval_count: 120,
          eval_count: 65,
        }),
      );
    };

    if (mode === 'slow') {
      const t = setTimeout(sendOk, Math.min(this.slowMs, 45));
      t.unref?.();
      return;
    }
    sendOk();
  }

  private buildStructuredReply(body: Record<string, unknown>): Record<string, unknown> {
    const format = (body.format ?? {}) as { properties?: Record<string, unknown> };
    const props = format.properties ?? {};

    if ('verdict' in props) {
      return { verdict: 'pass', issues: [] };
    }
    if ('template' in props && 'composition' in props) {
      return {
        template: 'game-result',
        composition: ['photo_a', 'photo_b'],
        altText: 'World Championship 2026 game result summary graphic',
      };
    }

    const messages = (body.messages ?? []) as Array<{ role?: string; content?: string }>;
    const fullText = messages.map((m) => m.content ?? '').join('\n');
    const slotMatch = /slot\s+"?([A-C])"?/i.exec(fullText);
    const slot = slotMatch?.[1] ?? 'A';
    const seq = ++this.candidateSeq;
    const approaches = ['Factual lead', 'Story angle', 'Reader hook'];
    const label = approaches[(seq - 1) % approaches.length]!;
    const headline = `${label} ${slot} (#${seq}): Gukesh D wins`;
    const caption = `${label} (#${seq}, slot ${slot}): Gukesh D defeated Sindarov J in the World Championship.`;

    return {
      headline,
      caption,
      channelTexts: {
        x: `${label} (#${seq}): Gukesh D beat Sindarov J.`,
      },
      claimKeys: ['game.result'],
      hashtags: ['#WorldChampionship'],
    };
  }

  async stop(): Promise<void> {
    for (const sock of this.pendingHangSockets) sock.destroy();
    this.pendingHangSockets.clear();
    if (!this.server) return;
    await new Promise<void>((resolve) => this.server!.close(() => resolve()));
    this.server = undefined;
  }
}
