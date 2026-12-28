import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { BasicCompactionEngine } from '@deepseek-ai/dsh-compaction-basic'
import { frameSummary } from '@deepseek-ai/dsh-compaction-basic/src/summarizer.ts'
import type { SummarizationInput, SummaryResult } from '@deepseek-ai/dsh-compaction-basic/src/summarizer.ts'
import LlmRuntime, { createAssistantMessage, createUserMessage, LlmAdapter } from '@deepseek-ai/dsh-llm'
import type { ContentBlock, LlmResolvedModelInfo, StreamChunk, UserMessage } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import SessionStore, { type Session } from '@deepseek-ai/dsh-session-store'
import PersistedSessionDataService from '@deepseek-ai/dsh-session-data-persisted'
import { createDetachedSession } from '@deepseek-ai/dsh-agent-loop-testkit'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import TokenMeter from '@deepseek-ai/dsh-token-meter'
import type { Agent } from '@deepseek-ai/dsh-agent'

const MODEL = 'mock'
const SIGNAL = new AbortController().signal
const PROMPT = 'older conversation history '.repeat(60)

class FixedSummaryEngine extends BasicCompactionEngine {
  override summarize(_input: SummarizationInput, _agent: Agent, _signal?: AbortSignal): Promise<SummaryResult> {
    return Promise.resolve({ summary: [{ type: 'text', text: 'checkpoint' }], provider: MODEL, model: MODEL })
  }
}

class OwnFrameEngine extends FixedSummaryEngine {
  protected override frameCheckpoint(summary: readonly ContentBlock[]): ContentBlock[] {
    return [{ type: 'text', text: 'Earlier, in short:' }, ...summary]
  }
}

class TextAdapter extends LlmAdapter {
  override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    return Promise.resolve({ provider, id: model, name: model, context: { contextWindow: 100_000 } })
  }

  override async * stream(): AsyncIterable<StreamChunk> {
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

function service<T extends BasicCompactionEngine>(
  Engine: new (ctx: Context, config: { auto: boolean; retainTail: boolean }) => T,
): { ctx: Context; engine: T } {
  const ctx = new Context()
  void new LlmRuntime(ctx)
  new PersistedSessionDataService(ctx)
  new SessionStore(ctx)
  new SessionProjectionRegistry(ctx)
  void new TokenMeter(ctx)
  ctx.llm.registerAdapter([MODEL], new TextAdapter())
  ctx.sessions.flush = () => Promise.resolve(false)
  return { ctx, engine: new Engine(ctx, { auto: false, retainTail: true }) }
}

function idleAgent(session: Session): Agent {
  return {
    session,
    options: { provider: MODEL, model: MODEL },
    runMaintenance<T>(task: (signal: AbortSignal) => Promise<T>): Promise<T> {
      return task(new AbortController().signal)
    },
  } as unknown as Agent
}

/** Three closed text turns, so a 0-token tail leaves something to compact. */
async function threeTurns(ctx: Context): Promise<Session> {
  const session = await createDetachedSession(ctx, { id: SessionId('checkpoint-frame') })
  for (const turn of [1, 2, 3]) {
    session.append('turn/start', { turn })
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: `${PROMPT} ${turn}` }],
      source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    session.append('step/start', { turn, step: 1 })
    if (turn === 1) {
      session.append('request/header', { header: { config: { provider: MODEL, model: MODEL } }, reason: 'initial' })
    }
    session.append('assistant/message', {
      stream: [],
      turn,
      step: 1,
      message: createAssistantMessage({ content: [{ type: 'text', text: `answer ${turn}` }], source: { provider: MODEL, model: MODEL } }),
    }, { surfaceOp: 'append' })
    session.append('step/end', { turn, step: 1 })
    session.append('turn/end', { turn, reason: { kind: 'completed' } })
  }
  return session
}

/** Content of the checkpoint `user/message` the compaction appended. */
function checkpointContent(session: Session): ContentBlock[] {
  const checkpoint = session.snapshotEvents()
    .flatMap(event => event.type === 'user/message' ? [event.data as UserMessage] : [])
    .find(message => message.source.kind === 'compact-checkpoint')
  expect(checkpoint).toBeDefined()
  return checkpoint!.content as ContentBlock[]
}

describe('frameCheckpoint', () => {
  it('frames the checkpoint with the default preamble and tags when not overridden', async () => {
    const { ctx, engine } = service(FixedSummaryEngine)
    const session = await threeTurns(ctx)

    expect(await engine.compactNow(idleAgent(session), SIGNAL)).not.toBeNull()
    expect(checkpointContent(session)).toEqual(frameSummary([{ type: 'text', text: 'checkpoint' }]))
  })

  it('carries a subclass frame, and nothing of the default, in the checkpoint', async () => {
    const { ctx, engine } = service(OwnFrameEngine)
    const session = await threeTurns(ctx)

    expect(await engine.compactNow(idleAgent(session), SIGNAL)).not.toBeNull()
    expect(checkpointContent(session)).toEqual([
      { type: 'text', text: 'Earlier, in short:' },
      { type: 'text', text: 'checkpoint' },
    ])
  })
})
