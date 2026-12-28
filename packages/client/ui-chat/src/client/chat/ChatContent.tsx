/** Reusable native Chat occurrences over the current authorized Session binding. */
import { useCallback, useEffect, useMemo } from 'react'
import { MarkdownDelegateProvider, type MarkdownMenuTarget } from '@deepseek-ai/dsh-client-ui-primitives/client'
import {
  fileMediaUrl, resolveWorkingDirectory, resolveWorkspacePath, sessionFileAddress,
} from '@deepseek-ai/dsh-util-workspace-path'
import type {} from '@deepseek-ai/dsh-working-directory/types'
import type { NodeKey, RenderEntry } from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { ChatContentProps, ChatEntryProps, ChatFlowHookContext } from '../contract/slots.ts'
import { ChatView } from './ChatView.tsx'
import css from './ChatView.module.css'

/** A fragment has no viewport of its own: its folds apply at once, without the enclosing viewport's motion. */
const FRAGMENT_FLOW: ChatFlowHookContext = {
  motion: {
    collapse: (_element, done) => { done() },
    reveal: () => {},
    cancelMotion: () => {},
  },
}

/** @param props - current Conversation owner. @returns the native main Chat occurrence. */
export function ChatEntry(props: ChatEntryProps) {
  return props.renderFactorySlot('conversation.chat.content', { variant: 'main',
    inspectCall: props.inspectCall, inspectRequest: props.inspectRequest, viewRequest: props.viewRequest,
    openView: props.openView, completeViewRequest: props.completeViewRequest })
}

/** @param props - source binding and occurrence selection. @returns native transcript records. */
export function ChatContent(props: ChatContentProps) {
  return props.variant === 'main' ? <ChatView {...props} /> : <ChatFragment {...props} />
}

function ChatFragment(props: ChatContentProps & { variant: 'fragment' }) {
  const { useChat, useSession, useProjection, renderSlot, loadImage, openFile, openExternalLink, resolveFilePath, useContextMenu,
    fileDrag, sessionId, forkAt, loadOlder, loadThrough, after, through, kinds, t } = props
  // The same message menus as the main Chat: one target spelling for files, links and images.
  const { getTriggerProps } = useContextMenu()
  const execHost = useProjection('workingDirectoryHost') ?? undefined
  const hostId = execHost?.id
  const getMarkdownTriggerProps = useCallback((target: MarkdownMenuTarget) => getTriggerProps(() => {
    const hostField = hostId === undefined ? {} : { hostId }
    switch (target.kind) {
      case 'file': return { kind: 'file', value: { sessionId, path: resolveFilePath(target.path), ...hostField,
        ...(target.line === undefined ? {} : { line: target.line }) } }
      case 'url': return { kind: 'url', value: { sessionId, url: target.url } }
      case 'image': return { kind: 'image', value: { sessionId, url: target.url, ...hostField,
        ...(target.name === undefined ? {} : { name: target.name }),
        ...(target.mediaType === undefined ? {} : { mediaType: target.mediaType }),
        ...(target.path === undefined ? {} : { path: resolveFilePath(target.path) }) } }
    }
  }), [getTriggerProps, hostId, resolveFilePath, sessionId])
  const order = useChat(s => s.order)
  const nodeStore = useChat(s => s.nodes)
  const cwd = useSession(s => s.cwd)
  const projectedCwd = useProjection('workingDirectory')
  // The directory the Session works in now, as the main Chat resolves a relative image target.
  const directory = execHost?.cwd ?? resolveWorkingDirectory(projectedCwd, cwd)
  const fileImages = useMemo(() => ({
    fileDrag,
    resolve: (path: string) => fileMediaUrl(document.baseURI, resolveWorkspacePath(directory, path)),
    resourceAddress: (path: string) => sessionFileAddress(sessionId, resolveWorkspacePath(directory, path), hostId),
    labels: {
      open: t('image.open'), loading: t('image.loading'), failed: t('image.failed'),
      dialog: t('image.dialog'), close: t('image.close'),
    },
  }), [directory, hostId, t, fileDrag, sessionId])
  const hasMore = useSession(s => s.hasMore)
  const loadingOlder = useSession(s => s.loadingOlder)
  const openError = useSession(s => s.openError)
  // The range's own Nodes: the Session's process groups span a whole Turn, which several fragments may share.
  const entries = useMemo<readonly RenderEntry[]>(() => order.flatMap((key) => {
    const node = nodeStore.get(key)
    return node !== undefined && kinds.some(kind => kind === node.kind)
      && (after === undefined || node.anchorSeq > after)
      && (through === undefined || node.anchorSeq <= through)
      ? [{ kind: 'node' as const, key: key as NodeKey }] : []
  }), [order, nodeStore, after, through, kinds])
  useEffect(() => {
    if (through !== undefined) void loadThrough(through)
  }, [through, loadThrough])
  const first = order[0] === undefined ? undefined : nodeStore.get(order[0])
  return <div data-chat-fragment={props.sessionId} style={{ display: 'contents' }}>
    {openError !== null && <div className={css.openError}>
      {t('chat.loadError', { message: openError.message, code: openError.code })}
    </div>}
    {hasMore && (after === undefined || first === undefined || first.anchorSeq > after) &&
      <div className={css.older}><button type="button" disabled={loadingOlder} onClick={loadOlder}>
        {loadingOlder ? t('loading') : t('chat.loadOlder')}
      </button></div>}
    <MarkdownDelegateProvider getTriggerProps={getMarkdownTriggerProps} openExternalLink={openExternalLink}
      openFile={openFile} fileImages={fileImages}>
      {renderSlot('conversation.chat.flow', {
        entries, pendingInputs: [], lastInputTurn: undefined, deferCollapse: false, fragment: true,
        cwd, openFile, inspectCall: undefined, inspectRequest: undefined, forkAt, loadImage,
      }, { hookContext: FRAGMENT_FLOW })}
    </MarkdownDelegateProvider>
  </div>
}
