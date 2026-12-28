/** CMP: a plugin's own compaction summary, applied atomically, compaction that keeps a whole last turn, a kept
 * tail counted in the model's tokens, and a plugin's own checkpoint frame (README.md, CMP). */
import { afterEach, describe, expect, it } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { BasicCompactionEngine } from '@deepseek-ai/dsh-compaction-basic'
import { LlmError } from '@deepseek-ai/dsh-llm'
import type { ContentBlock, GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import TokenMeter from '@deepseek-ai/dsh-token-meter'
import * as CommandCompact from '@deepseek-ai/dsh-command-compact'
import CommandRuntime from '@deepseek-ai/dsh-commands'
import { host, open, person, ScriptedModel, text } from './harness.ts'

let ctx: Context | undefined
afterEach(async () => {
  await ctx?.fiber.dispose()
  ctx = undefined
})

type Summarize = BasicCompactionEngine['summarize']
const sent = (options: GenerateOptions): string => JSON.stringify(options.messages)
const OLD = 'older words '.repeat(80)

/** The engine with its summary replaced and a tail kept as messages, as Asuna's RoleCompactionEngine is configured. */
function engine(target: Context, summarize: (...args: Parameters<Summarize>) => ReturnType<Summarize>): BasicCompactionEngine {
  class Own extends BasicCompactionEngine {
    override summarize(...args: Parameters<Summarize>): ReturnType<Summarize> { return summarize(...args) }
  }
  return new Own(target, { auto: false, retainTail: true })
}

/** Three closed turns; the last one has its own words. */
async function threeTurns(target: Context): Promise<Agent> {
  const agent = await open(target, 'cmp')
  for (const words of [`turn one ${OLD}`, `turn two ${OLD}`, 'turn three, kept word for word']) {
    agent.followup(person(words))
    await agent.whenIdle()
  }
  return agent
}

const userSeqs = (agent: Agent) => agent.session.snapshotEvents().filter(event => event.type === 'user/message').map(event => event.seq)

describe('CMP. Compaction', () => {
  it('CMP-3 compaction now keeps everything from a chosen sequence number verbatim and replaces what came before', async () => {
    const run = await host(new ScriptedModel([text('one'), text('two'), text('three'), text('after')], { context: { contextWindow: 100_000 } }))
    ctx = run.ctx
    await ctx.plugin(TokenMeter)
    const compaction = engine(ctx, () => Promise.resolve({ summary: [{ type: 'text', text: 'OWN CHECKPOINT' }], provider: 'scripted', model: 'scripted' }))
    expect(compaction.compactNow.length).toBeGreaterThanOrEqual(4)
    const agent = await threeTurns(ctx)
    const keepFrom = userSeqs(agent)[2]!

    const result = await compaction.compactNow(agent, new AbortController().signal, undefined, { keepFrom })
    expect(result).toMatchObject({ compactionId: expect.any(String) as string, shadowedSeqs: expect.any(Array) as unknown[] })
    expect(result!.shadowedSeqs).not.toContain(keepFrom)

    agent.followup(person('next'))
    await agent.whenIdle()
    const next = sent(run.model.requests.at(-1)!)
    expect(next).toContain('OWN CHECKPOINT')
    expect(next).toContain('turn three, kept word for word')
    expect(next).toContain('three')
    expect(next).not.toContain('turn one')
  })

  it('CMP-2 a summary that throws leaves the conversation exactly as it was', async () => {
    const run = await host(new ScriptedModel([text('one'), text('two'), text('three'), text('after')], { context: { contextWindow: 100_000 } }))
    ctx = run.ctx
    await ctx.plugin(TokenMeter)
    const compaction = engine(ctx, () => Promise.reject(new Error('summary failed')))
    const agent = await threeTurns(ctx)
    const before = [...agent.session.surface.nodes]

    await expect(compaction.compactNow(agent, new AbortController().signal, undefined, { keepFrom: userSeqs(agent)[2]! })).rejects.toThrow()
    expect([...agent.session.surface.nodes]).toEqual(before)

    agent.followup(person('next'))
    await agent.whenIdle()
    expect(sent(run.model.requests.at(-1)!)).toContain('turn one')
  })

  it('CMP-1 the engine takes the thresholds Asuna configures, and the token meter a plugin reads measures a session', async () => {
    const run = await host(new ScriptedModel([text('one')], { context: { contextWindow: 100_000 } }))
    ctx = run.ctx
    await ctx.plugin(TokenMeter)
    expect(() => new BasicCompactionEngine(ctx!, {
      auto: false, thresholdRatio: 0.8, headroomTokens: 8_000, maxTokens: 4_000, retainTail: true, retainRatio: 0.2,
      modelPolicies: [{ provider: 'scripted', model: 'scripted', thresholdRatio: 0.7, headroomTokens: 4_000 }],
    })).not.toThrow()
    const agent = await open(ctx, 'cmp-1')
    agent.followup(person('measure me'))
    await agent.whenIdle()
    expect(ctx.tokenMeter.measure(agent.session).totalTokens).toBeGreaterThan(0)
  })
})

describe('TL. Commands', () => {
  it('TL-6 a plugin registers its own command, and /compact on an agent says how many history items it compacted', async () => {
    const run = await host(new ScriptedModel([text('one'), text('two'), text('three')], { context: { contextWindow: 100_000 } }))
    ctx = run.ctx
    await ctx.plugin(TokenMeter)
    await ctx.plugin(CommandRuntime)
    class Own extends BasicCompactionEngine {
      override summarize(): ReturnType<Summarize> {
        return Promise.resolve({ summary: [{ type: 'text', text: 'OWN CHECKPOINT' }], provider: 'scripted', model: 'scripted' })
      }
    }
    await ctx.plugin(Own, { auto: false })
    await ctx.plugin(CommandCompact)
    ctx.commands.register({ name: 'heartbeat', description: 'beat', handler: () => Promise.resolve({ kind: 'success', text: 'beat' }) })
    const agent = await threeTurns(ctx)
    const signal = new AbortController().signal

    const beat = await ctx.commands.execute(agent, '/heartbeat', [], signal)
    expect(beat?.result).toMatchObject({ kind: 'success', text: 'beat' })
    const done = await ctx.commands.execute(agent, '/compact', [], signal)
    expect(done?.result.kind).toBe('success')
    const counted = /Compacted (\d+) history items \(~(\d+) tokens\)/.exec(done?.result.text ?? '')
    expect(counted).not.toBeNull()
    expect(Number(counted![1])).toBeGreaterThan(0)
  })
})

describe('CMP. Overflow', () => {
  it('CMP-5 a request that overflows the window is compacted once and, failing again, ends the turn with the overflow code', async () => {
    const overflow = () => { throw new LlmError('too long', 'CONTEXT_WINDOW_EXCEEDED') }
    const run = await host(new ScriptedModel([text('one'), text('two'), text('three'), overflow, overflow, overflow],
      { context: { contextWindow: 100_000 } }))
    ctx = run.ctx
    await ctx.plugin(TokenMeter)
    let summaries = 0
    class Own extends BasicCompactionEngine {
      override summarize(): ReturnType<Summarize> {
        summaries += 1
        return Promise.resolve({ summary: [{ type: 'text', text: 'OWN CHECKPOINT' }], provider: 'scripted', model: 'scripted' })
      }
    }
    await ctx.plugin(Own, { auto: true })
    const agent = await threeTurns(ctx)
    const codes: string[] = []
    ctx.on('agent/error', ({ agent: subject, error }) => {
      type Link = { code?: string; cause?: unknown } | undefined
      if (subject === agent) for (let at = error as Link; at; at = at.cause as Link) if (at.code) codes.push(at.code)
    })
    agent.followup(person('one more'))
    await agent.whenIdle()
    expect(summaries).toBe(1)
    expect(codes).toContain('CONTEXT_WINDOW_EXCEEDED')
  })
})

describe('CMP. Pressure', () => {
  it('CMP-6 a pressure compaction keeps its recent tail in provider tokens, so the next request is below the threshold it was checked against', async () => {
    // The provider counts twice DSH's estimate, as it does for mixed code and Chinese. A tail counted in the estimate
    // would hold twice the tokens it names, the compaction would end at or above its own threshold, and every next
    // step would compact again.
    const live: { agent?: Agent } = {}
    const provider: number[] = []
    const reported = (reply: string) => (): StreamChunk[] => {
      provider.push(2 * ctx!.tokenMeter.measure(live.agent!.session).surfaceTokens)
      const usage = { inputTokens: provider.at(-1)!, outputTokens: 1 }
      return text(reply).map(chunk => chunk.type === 'usage' ? { ...chunk, usage } : chunk)
    }
    const info = { context: { contextWindow: 1_000_000 }, defaultMaxTokens: 16 }
    const run = await host(new ScriptedModel(['one', 'two', 'three', 'four'].map(reported), info))
    ctx = run.ctx
    await ctx.plugin(TokenMeter)
    const agent = live.agent = await open(ctx, 'cmp-6')
    for (const words of [`turn one ${OLD}`, `turn two ${OLD}`, `turn three ${OLD}`]) {
      agent.followup(person(words))
      await agent.whenIdle()
    }
    const measured = ctx.tokenMeter.measure(agent.session)
    expect(measured.baseline.kind).toBe('usage')

    const estimated = measured.surfaceTokens
    info.context.contextWindow = 3 * estimated
    const threshold = Math.floor(0.5 * info.context.contextWindow)
    expect(measured.totalTokens).toBeGreaterThanOrEqual(threshold)
    let summaries = 0
    class Own extends BasicCompactionEngine {
      override summarize(): ReturnType<Summarize> {
        summaries += 1
        return Promise.resolve({ summary: [{ type: 'text', text: 'OWN CHECKPOINT' }], provider: 'scripted', model: 'scripted' })
      }
    }
    await ctx.plugin(Own, { auto: true, thresholdRatio: 0.5, headroomTokens: 1, maxTokens: 64, retainTail: true,
      retainTokens: Math.floor(0.6 * estimated) })
    agent.followup(person('turn four'))
    await agent.whenIdle()
    expect(summaries).toBe(1)
    expect(provider.at(-1)).toBeLessThan(threshold)
    // There is a tail: the newest turn before this one is still its own messages, and the oldest is not.
    const next = sent(run.model.requests.at(-1)!)
    expect(next).toContain('turn three')
    expect(next).not.toContain('turn one')
  })
})

describe('CMP. Checkpoint frame', () => {
  const OWN: ContentBlock[] = [{ type: 'text', text: 'OWN CHECKPOINT' }]
  /** The engine with its summary and, optionally, its frame replaced, as Asuna's RoleCompactionEngine replaces both. */
  function framed(target: Context, frame?: (summary: readonly ContentBlock[]) => ContentBlock[]): BasicCompactionEngine {
    class Own extends BasicCompactionEngine {
      override summarize(): ReturnType<Summarize> { return Promise.resolve({ summary: OWN, provider: 'scripted', model: 'scripted' }) }
      protected override frameCheckpoint(summary: readonly ContentBlock[]): ContentBlock[] {
        return frame === undefined ? super.frameCheckpoint(summary) : frame(summary)
      }
    }
    return new Own(target, { auto: false, retainTail: true })
  }
  const compactLastTurnKept = async (compaction: BasicCompactionEngine, agent: Agent) =>
    compaction.compactNow(agent, new AbortController().signal, undefined, { keepFrom: userSeqs(agent)[2]! })

  it('CMP-7 the frame hook is called once with the summary blocks, and its return is what the checkpoint carries', async () => {
    const run = await host(new ScriptedModel([text('one'), text('two'), text('three'), text('after')], { context: { contextWindow: 100_000 } }))
    ctx = run.ctx
    await ctx.plugin(TokenMeter)
    const calls: (readonly ContentBlock[])[] = []
    const compaction = framed(ctx, (summary) => {
      calls.push(summary)
      return [{ type: 'text', text: 'OWN FRAME' }, ...summary]
    })
    const agent = await threeTurns(ctx)

    expect(await compactLastTurnKept(compaction, agent)).not.toBeNull()
    expect(calls).toEqual([OWN])
    agent.followup(person('next'))
    await agent.whenIdle()
    const next = sent(run.model.requests.at(-1)!)
    expect(next).toContain('OWN FRAME')
    expect(next).toContain('OWN CHECKPOINT')
    expect(next).not.toContain('compacted-summary')
  })

  it('CMP-7 by default the checkpoint carries the summary inside the <compacted-summary> tags of DSH', async () => {
    const run = await host(new ScriptedModel([text('one'), text('two'), text('three'), text('after')], { context: { contextWindow: 100_000 } }))
    ctx = run.ctx
    await ctx.plugin(TokenMeter)
    const agent = await threeTurns(ctx)

    expect(await compactLastTurnKept(framed(ctx), agent)).not.toBeNull()
    agent.followup(person('next'))
    await agent.whenIdle()
    expect(sent(run.model.requests.at(-1)!)).toMatch(/<compacted-summary>[^]*OWN CHECKPOINT[^]*<\/compacted-summary>/)
  })

  it('CMP-7 the size check prices what the frame hook returns: a frame larger than the span fails and changes nothing', async () => {
    const run = await host(new ScriptedModel([text('one'), text('two'), text('three')], { context: { contextWindow: 100_000 } }))
    ctx = run.ctx
    await ctx.plugin(TokenMeter)
    const compaction = framed(ctx, summary => [{ type: 'text', text: OLD.repeat(10) }, ...summary])
    const agent = await threeTurns(ctx)
    const before = [...agent.session.surface.nodes]

    await expect(compactLastTurnKept(compaction, agent)).rejects.toThrow(/smaller/)
    expect([...agent.session.surface.nodes]).toEqual(before)
  })
})
