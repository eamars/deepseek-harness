/**
 * Sessions a plugin writes while their Agent is not loaded (README.md, SES-4, SES-5, SES-12, SES-13, SES-14): created
 * cold with a seed, appended to cold and checkpointed for the sidebar, checked without loading, and every stored event
 * passing through the mounted persistence service.
 */
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { SessionId, SessionLogOffset, SessionSeq } from '@deepseek-ai/dsh-session'
import type { SessionEvent, SessionHeader } from '@deepseek-ai/dsh-session'
import SessionPersistence from '@deepseek-ai/dsh-session-persistence'
import type { SessionHandle, SessionPersistenceCreateOptions } from '@deepseek-ai/dsh-session-persistence'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import { Session } from '@deepseek-ai/dsh-session-store'
import SessionProjectionCache from '@deepseek-ai/dsh-session-projection-cache'
import SessionTitle from '@deepseek-ai/dsh-session-title'
import { agentPresetProjectionDefinition } from '@deepseek-ai/dsh-agent-preset-registry'
import Storage from '@deepseek-ai/dsh-storage'
import {
  apply as storageJsonApply, Config as storageJsonConfig, inject as storageJsonInject, name as storageJsonName,
} from '@deepseek-ai/dsh-storage-json'
import {
  apply as storageDomainApply, Config as storageDomainConfig, inject as storageDomainInject, name as storageDomainName,
} from '@deepseek-ai/dsh-storage-domain'
import { createToolResultMessage, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions } from '@deepseek-ai/dsh-llm'
import { readFileSync } from 'node:fs'
import { host, MODEL, person, scratch, ScriptedModel, text } from './harness.ts'

let ctx: Context | undefined
let folder: { root: string; remove: () => void } | undefined
afterEach(async () => {
  await ctx?.fiber.dispose()
  folder?.remove()
  ctx = undefined
  folder = undefined
})

const sent = (options: GenerateOptions): string => JSON.stringify({ system: options.system, messages: options.messages })
const titleData = (title: string) => ({ title, source: { kind: 'user' as const }, messageSeqs: [] })

/** What passed through the wrapping persistence, per session: handle appends, a fork's own events handed to create, and live events. */
interface Seen { appended: Map<string, SessionEvent[]>; created: Map<string, SessionEvent[]>; published: Map<string, SessionEvent[]> }

const record = (into: Map<string, SessionEvent[]>, id: string, events: readonly SessionEvent[]) => {
  into.set(id, [...into.get(id) ?? [], ...events])
}

/**
 * Mount DSH's JSONL persistence the way Asuna does (cognition-core persistence.js): in a scope of its own, behind a
 * public service that delegates to it, with the backend's live-event subscription passing through the same seam.
 */
async function wrappedPersistence(root: string, seen: Seen): Promise<void> {
  const outer = ctx!
  const scope = outer.isolate('sessionPersistence').extend({
    on: ((event: string, listener: (...args: never[]) => unknown, ...options: never[]) => outer.on(event as never, (event === 'session/event'
      ? (session: { id: string }, value: SessionEvent) => {
        record(seen.published, session.id, [value])
        return (listener as (...args: unknown[]) => unknown)(session, value)
      }
      : listener) as never, ...options)) as never,
  })
  await scope.plugin(JsonlSessionPersistence, { root, compression: 'none' })
  const backend = await new Promise<SessionPersistence>((resolve) => {
    scope.inject(['sessionPersistence'], inner => resolve(inner.sessionPersistence))
  })
  const wrap = (handle: SessionHandle): SessionHandle => {
    const append = handle.append.bind(handle)
    return Object.assign(Object.create(handle) as SessionHandle, {
      append: (events: readonly SessionEvent[], options?: never) => {
        record(seen.appended, handle.header.id, events)
        return append(events, options)
      },
    })
  }
  class Wrapped extends SessionPersistence {
    override async create(header: SessionHeader, options?: SessionPersistenceCreateOptions): Promise<SessionHandle> {
      record(seen.created, header.id, options?.parentSource?.continuation ?? [])
      return wrap(await backend.create(header, options))
    }

    override async open(...args: Parameters<SessionPersistence['open']>): Promise<SessionHandle> {
      return wrap(await backend.open(...args))
    }

    override flush() { return backend.flush() }
    override stat(...args: Parameters<SessionPersistence['stat']>) { return backend.stat(...args) }
    override list(...args: Parameters<SessionPersistence['list']>) { return backend.list(...args) }
    override capabilities() { return backend.capabilities() }
    override reserveDeletion(...args: Parameters<SessionPersistence['reserveDeletion']>) { return backend.reserveDeletion(...args) }
  }
  await outer.plugin({ name: 'icd-wrapped-persistence', apply: (inner: Context) => { new Wrapped(inner) } })
}

/**
 * A Web Host's session stack: JSONL persistence, the storage domain, session titles and the projection cache the
 * sidebar reads. With `seen`, the persistence is mounted the way Asuna mounts it, recording what passes.
 */
async function coldHost(model: ScriptedModel, seen?: Seen) {
  folder = scratch()
  const sessions = join(folder.root, 'sessions')
  const run = await host(model, seen === undefined ? { root: sessions } : {})
  ctx = run.ctx
  if (seen !== undefined) await wrappedPersistence(sessions, seen)
  await ctx.plugin(Storage)
  const storageJson = { name: storageJsonName, inject: storageJsonInject, apply: storageJsonApply, Config: storageJsonConfig }
  await ctx.plugin(storageJson, { root: folder.root })
  await ctx.plugin({ name: storageDomainName, inject: storageDomainInject, apply: storageDomainApply, Config: storageDomainConfig }, { backend: 'json' })
  await ctx.plugin(SessionTitle, { fallbackMaxWords: 5, fallbackMaxBytes: 40, maxTitleBytes: 80 })
  await ctx.plugin(SessionProjectionCache, { writeEveryEvents: 100, writeIntervalMs: 60_000 })
  return run
}

/** A stored conversation of one finished turn whose Agent is no longer loaded; returns its stored events. */
async function storedConversation(id: string): Promise<SessionEvent[]> {
  const handle = await ctx!.agents.create({ sessionId: SessionId(id), agentOptions: { ...MODEL } })
  handle.agent.followup(person(`first words of ${id}`))
  await handle.agent.whenIdle()
  await ctx!.sessions.flush(handle.agent.session)
  await handle.dispose()
  return storedEvents(id)
}

async function storedEvents(id: string): Promise<SessionEvent[]> {
  const handle = await ctx!.sessionPersistence.open(SessionId(id), 'read')
  try {
    return (await handle.read()).events.slice()
  } finally {
    await handle.close()
  }
}

/** The title the sidebar shows for a session that is not loaded: read from its checkpoint by header alone. */
async function listedTitle(id: string): Promise<unknown> {
  const header = (await ctx!.sessionPersistence.stat(SessionId(id)))!.header
  return ctx!.sessionProjections.getProjectionsFromCache(header, ['title'])?.values['title']
}

describe('SES. Cold sessions', () => {
  it('SES-12 a conversation created cold, seeded with events and with its metadata, is stored, listed with its title, and loads', async () => {
    const run = await coldHost(new ScriptedModel([text('source answer'), text('continued')]))
    const source = await storedConversation('ses-12-source')
    const seed = source.slice(0, source.findLastIndex(event => event.type === 'turn/end') + 1)

    const id = SessionId('ses-12')
    const data = await run.ctx.sessionData.create(id, { cwd: folder!.root, agentPreset: 'asuna', isSeeded: true, parentSession: SessionId('ses-12-source') },
      { seed, inheritedEventCount: SessionLogOffset(seed.length) })
    const session = Session.fromData(data, { mode: 'create' })
    session.append('session/title', titleData('Made cold'))
    await data.flush()
    await run.ctx.sessionProjectionCache.writeData(data)
    await data.close()

    const header = (await run.ctx.sessionPersistence.stat(id))?.header
    expect(header).toMatchObject({ id, agentPreset: 'asuna', isSeeded: true, parentSession: 'ses-12-source' })
    expect(await listedTitle('ses-12')).toBe('Made cold')

    const resumed = await run.ctx.agents.resume({ resumeSessionId: id, agentOptions: { ...MODEL } })
    resumed.agent.followup(person('carry on'))
    await resumed.agent.whenIdle()
    expect(sent(run.model.requests.at(-1)!)).toContain('first words of ses-12-source')
    expect(sent(run.model.requests.at(-1)!)).toContain('carry on')
  })

  it('SES-4 after a cold append the checkpoint is written with nothing appended, and the sidebar shows the new title without a load', async () => {
    const run = await coldHost(new ScriptedModel([text('hello')]))
    await storedConversation('ses-4')
    expect(await listedTitle('ses-4')).not.toBe('Renamed cold')

    // Asuna's cold write: the stored log read, appended with caller-assigned sequence numbers, flushed.
    const cold = await run.ctx.sessionPersistence.open(SessionId('ses-4'), 'write')
    try {
      const { events } = await cold.read()
      await cold.append([{ type: 'session/title', data: titleData('Renamed cold'), seq: SessionSeq(events.length), time: Date.now() } as never])
      await cold.flush()
    } finally {
      await cold.close()
    }
    const before = await storedEvents('ses-4')

    // Read-mode data holds no handle: the read closed it.
    await run.ctx.sessionProjectionCache.writeData(await run.ctx.sessionData.open(SessionId('ses-4'), { mode: 'read' }))

    expect(await storedEvents('ses-4')).toEqual(before)
    expect(before.at(-1)?.type).toBe('session/title')
    expect(await listedTitle('ses-4')).toBe('Renamed cold')
  })

  it('SES-4 a loaded session\'s checkpoint is its own: writing it from data is refused', async () => {
    const run = await coldHost(new ScriptedModel([text('hello')]))
    await storedConversation('ses-4-live')
    const live = await run.ctx.agents.resume({ resumeSessionId: SessionId('ses-4-live'), agentOptions: { ...MODEL } })
    const data = await run.ctx.sessionData.open(SessionId('ses-4-live'), { mode: 'read' })
    await expect(run.ctx.sessionProjectionCache.writeData(data)).rejects.toThrow(/is loaded/)
    await live.dispose()
  })

  it('SES-4 a log that ends in an unfinished turn is refused for a checkpoint from read-mode data, and no stored row passes the stored log', async () => {
    const run = await coldHost(new ScriptedModel([text('hello')]))
    await storedConversation('ses-4-unfinished')
    // What a Host stopped mid-turn leaves: a turn started and never ended.
    const cold = await run.ctx.sessionPersistence.open(SessionId('ses-4-unfinished'), 'write')
    try {
      const { events } = await cold.read()
      await cold.append([{ type: 'turn/start', data: { turn: 2 }, seq: SessionSeq(events.length), time: Date.now() } as never])
      await cold.flush()
    } finally {
      await cold.close()
    }
    const stored = await storedEvents('ses-4-unfinished')

    const data = await run.ctx.sessionData.open(SessionId('ses-4-unfinished'), { mode: 'read' })
    // The read open closes the turn in memory only.
    expect(data.persistedEventCount).toBe(stored.length)
    expect(data.seq).toBeGreaterThan(stored.length)
    await expect(run.ctx.sessionProjectionCache.writeData(data)).rejects.toThrow(/its stored log lacks/)

    const header = (await run.ctx.sessionPersistence.stat(SessionId('ses-4-unfinished')))!.header
    const rows = Object.values(run.ctx.sessionProjectionCache.checkpointRowsForHeader(header) ?? {}) as { seq: number }[]
    for (const row of rows) expect(row.seq).toBeLessThan(stored.length)
    expect(await storedEvents('ses-4-unfinished')).toEqual(stored)
  })

  it('SES-13 without loading it, a stored session is checked as a resume checks it: a readable one opens, a broken one is refused by both', async () => {
    const run = await coldHost(new ScriptedModel([text('hello')]))
    await storedConversation('ses-13')
    await run.ctx.sessionData.open(SessionId('ses-13'), { mode: 'read' })
    // A read check takes no writer.
    await (await run.ctx.sessionPersistence.open(SessionId('ses-13'), 'write')).close()

    const cold = await run.ctx.sessionPersistence.open(SessionId('ses-13'), 'write')
    try {
      const { events } = await cold.read()
      // A tool result for a call the log never made: the surface replay a resume runs refuses it.
      await cold.append([{ type: 'tool/result', surfaceOp: 'append', seq: SessionSeq(events.length), time: Date.now(),
        data: { turn: 9, step: 1, message: createToolResultMessage({ callId: ToolCallId('never-called'), content: [{ type: 'text', text: 'x' }], isError: false }) } } as never])
      await cold.flush()
    } finally {
      await cold.close()
    }
    const resumeFailure = await run.ctx.agents.resume({ resumeSessionId: SessionId('ses-13'), agentOptions: { ...MODEL } })
      .then(() => undefined, (error: unknown) => error)
    expect(resumeFailure).toBeDefined()
    const readFailure = await run.ctx.sessionData.open(SessionId('ses-13'), { mode: 'read' }).then(() => undefined, (error: unknown) => error)
    expect(readFailure).toBeInstanceOf(Error)
    expect((readFailure as Error).message).toBe((resumeFailure as Error).message)
  })

  it('SES-14 a session created with a preset in its metadata has that preset recorded, so DSH appends no preset of its own', async () => {
    const run = await coldHost(new ScriptedModel([]))
    const presets = await run.ctx.sessionProjections.register(agentPresetProjectionDefinition)
    const withPreset = await run.ctx.agents.create({ sessionId: SessionId('ses-14'), meta: { agentPreset: 'asuna' }, agentOptions: { ...MODEL } })
    const without = await run.ctx.agents.create({ sessionId: SessionId('ses-14-none'), agentOptions: { ...MODEL } })
    expect(presets.stateOf(withPreset.agent.session)).toBe('asuna')
    expect(presets.stateOf(without.agent.session)).toBeNull()
    // The registry records a composition before a first turn only while that state is null.
    const registry = readFileSync(new URL('../../packages/preset/agent-preset-registry/src/index.ts', import.meta.url), 'utf8')
    expect(registry).toMatch(new RegExp(String.raw`this\.agentPresetProjectionHandle\.stateOf\(agent\.session\) !== null\) return\s+`
      + String.raw`agent\.session\.append\('agent-preset\/selected'`))
  })

  it('SES-5 every event DSH stores passes through the mounted persistence, or is a fork\'s copy of its parent\'s stored event, its ignorable mark kept', async () => {
    const seen: Seen = { appended: new Map(), created: new Map(), published: new Map() }
    const run = await coldHost(new ScriptedModel([text('hello')]), seen)
    const own = (await storedConversation('ses-5-parent')).length
    const cold = await run.ctx.sessionPersistence.open(SessionId('ses-5-parent'), 'write')
    await cold.append([{ type: 'asuna/stage', data: { stage: 'icd' }, ignorable: true, seq: own, time: Date.now() } as never])
    await cold.close()
    const seededFrom = await storedEvents('ses-5-parent')
    const seededSeed = seededFrom.slice(0, seededFrom.findLastIndex(event => event.type === 'turn/end') + 1)
    const seededData = await run.ctx.sessionData.create(SessionId('ses-5-seeded'), { isSeeded: true }, { seed: seededSeed,
      inheritedEventCount: SessionLogOffset(seededSeed.length) })
    const seeded = await run.ctx.agents.createFromData(seededData, { agentOptions: { ...MODEL } })
    await run.ctx.sessions.flush(seeded.agent.session)
    await seeded.dispose()

    const parent = await run.ctx.sessionData.open(SessionId('ses-5-parent'), { mode: 'read' })
    const fork = await parent.fork(SessionId('ses-5-fork'), { at: SessionSeq(own) })
    await fork.flush()
    await fork.close()

    const key = (event: SessionEvent) => `${event.seq}:${event.type}`
    for (const id of ['ses-5-parent', 'ses-5-seeded', 'ses-5-fork']) {
      const passed = new Set([...seen.appended.get(id) ?? [], ...seen.created.get(id) ?? [], ...seen.published.get(id) ?? []].map(key))
      const stored = await storedEvents(id)
      expect(stored.length, id).toBeGreaterThan(0)
      // A fork's inherited events are copied by the backend from the parent's stored log.
      const inherited = id === 'ses-5-fork' ? own + 1 : 0
      expect(stored.slice(0, inherited)).toEqual(seededFrom.slice(0, inherited))
      expect(stored.slice(inherited).filter(event => !passed.has(key(event))).map(key), id).toEqual([])
    }
    expect((await storedEvents('ses-5-fork'))[own]).toMatchObject({ type: 'asuna/stage', ignorable: true })
    expect(seen.created.get('ses-5-fork')?.length).toBeGreaterThan(0)
  })
})
