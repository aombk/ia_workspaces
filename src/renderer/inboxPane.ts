/**
 * Every agent parked on a human, from every workspace, in one list.
 *
 * The blocked bar already puts an agent's question in front of you — but only
 * inside the pane asking it, which is the one place you have to have found
 * first. Six workspaces deep that is the whole problem: the tab is tinted, the
 * workspace is tinted, and you still have to go looking. This is the same
 * question and the same answer buttons, somewhere you can leave open.
 *
 * It draws from the declared agent state and nothing else. Unseen-activity is
 * not represented here on purpose: a bell means "something happened", and this
 * is a list of things that will not proceed until you act.
 */
import { backend } from '../backend'
import { store, paneLabel } from './state'
import type { AuxPane } from './auxPane'
import type { PaneAgentState } from '../shared/types'
import type { SuggestedTask } from '../shared/suggestedTask'
import type { SecretRequest } from '../shared/secretRequest'

export interface InboxPaneHooks {
  /** Bring the asking pane to the front, the way a notification does. */
  jumpToPane(workspaceId: string, paneId: string): void
  /** Starts it: in a tab of its workspace, in a worktree of its own, or in the agent that suggested it. */
  startSuggested(task: SuggestedTask, how: 'tab' | 'worktree' | 'here'): Promise<void>
  dismissSuggested(task: SuggestedTask): void
  /** Opens the box to type it in. */
  enterSecret(ask: SecretRequest): void
}

/** One row's worth of resolved context, so render() does no lookups. */
interface Entry {
  agent: PaneAgentState
  workspaceId: string
  workspaceName: string
  workspaceColor: string
  where: string
}

export class InboxPane implements AuxPane {
  readonly element: HTMLDivElement
  private readonly list: HTMLDivElement
  private signature = ''
  private suggested: SuggestedTask[] = []
  private secrets: SecretRequest[] = []
  private disposed = false

  constructor(
    readonly paneId: string,
    private readonly hooks: InboxPaneHooks
  ) {
    this.element = document.createElement('div')
    this.element.className = 'inbox-pane'

    const head = document.createElement('div')
    head.className = 'inbox-head'
    const title = document.createElement('span')
    title.className = 'inbox-title'
    title.textContent = 'Waiting for you'
    head.appendChild(title)
    this.element.appendChild(head)

    // The list is empty most of the time, which is exactly when it most needs
    // to say what it would contain.
    const about = document.createElement('div')
    about.className = 'pane-about'
    about.textContent =
      'Every Claude Code or Codex pane, in any workspace, that has stopped and is waiting on an answer from you. It stays listed until the agent says it is unblocked. Tasks an agent suggests are listed below; nothing starts until you press Start.'
    this.element.appendChild(about)

    this.list = document.createElement('div')
    this.list.className = 'inbox-list'
    this.element.appendChild(this.list)

    this.sync()
  }

  private entries(): Entry[] {
    const out: Entry[] = []
    for (const agent of store.blockedPanes()) {
      const workspace = store.workspaceOfPane(agent.paneId)
      const pane = store.pane(agent.paneId)
      // A blocked agent whose pane has since been closed has nothing to jump to
      // and no way to be answered. Drop it rather than draw a dead row.
      if (!workspace || !pane) continue
      out.push({
        agent,
        workspaceId: workspace.id,
        workspaceName: workspace.name,
        workspaceColor: workspace.color,
        where: paneLabel(pane),
      })
    }
    return out
  }

  setSuggested(tasks: SuggestedTask[]): void {
    this.suggested = tasks
  }

  setSecrets(asks: SecretRequest[]): void {
    this.secrets = asks
  }

  /**
   * Redraws only when something in the list actually changed.
   *
   * `sync` runs on every app render — a keystroke's worth of throughput
   * anywhere repaints the status bar and would otherwise rebuild this list
   * under the user's cursor, losing the button they were about to press.
   */
  sync(): void {
    if (this.disposed) return
    const entries = this.entries()
    const signature = entries
      .map(
        (e) =>
          `${e.agent.paneId}|${e.agent.blockedReason ?? ''}|${e.agent.answeredAt ?? ''}|${e.where}|` +
          e.agent.choices.map((c) => c.id + c.label).join(',')
      )
      .concat(this.suggested.map((s) => `${s.id}|${store.workspaces.find((w) => w.id === s.workspaceId)?.name}`))
      .concat(this.secrets.map((s) => s.id))
      .join('\n')
    if (signature === this.signature) return
    this.signature = signature

    this.list.replaceChildren()
    if (!entries.length && !this.suggested.length && !this.secrets.length) {
      const empty = document.createElement('div')
      empty.className = 'inbox-empty'
      empty.textContent = 'Nothing is waiting on you right now.'
      this.list.appendChild(empty)
      return
    }
    for (const ask of this.secrets) this.list.appendChild(this.secretRow(ask))
    for (const entry of entries) this.list.appendChild(this.row(entry))
    if (!this.suggested.length) return
    const heading = document.createElement('div')
    heading.className = 'inbox-section'
    heading.textContent = 'Suggested tasks'
    this.list.appendChild(heading)
    for (const task of this.suggested) this.list.appendChild(this.suggestedRow(task))
  }

  private secretRow(ask: SecretRequest): HTMLElement {
    const workspace = store.workspaceOfPane(ask.paneId)
    const from = store.pane(ask.paneId)
    const row = document.createElement('div')
    row.className = 'inbox-row'
    row.style.setProperty('--workspace-color', workspace?.color ?? '')
    const where = document.createElement('button')
    where.className = 'inbox-where'
    where.title = 'Go to this pane'
    const dot = document.createElement('span')
    dot.className = 'inbox-dot'
    const name = document.createElement('span')
    name.className = 'inbox-where__name'
    name.textContent = [workspace?.name, from && paneLabel(from)].filter(Boolean).join(' · ')
    where.append(dot, name)
    where.addEventListener('click', () => workspace && this.hooks.jumpToPane(workspace.id, ask.paneId))
    const title = document.createElement('div')
    title.className = 'inbox-reason'
    title.textContent = `Needs ${ask.name}`
    const why = document.createElement('div')
    why.className = 'inbox-task'
    why.textContent = ask.reason
    const actions = document.createElement('div')
    actions.className = 'inbox-actions'
    const enter = document.createElement('button')
    enter.className = 'inbox-choice default'
    enter.textContent = 'Type it in…'
    enter.addEventListener('click', () => this.hooks.enterSecret(ask))
    const no = document.createElement('button')
    no.className = 'inbox-choice'
    no.textContent = 'Decline'
    no.addEventListener('click', () => void backend().secrets?.decline(ask.id))
    actions.append(enter, no)
    row.append(where, title, why, actions)
    return row
  }

  private suggestedRow(task: SuggestedTask): HTMLElement {
    const workspace = store.workspaces.find((w) => w.id === task.workspaceId)
    const from = store.pane(task.paneId)
    const row = document.createElement('div')
    row.className = 'inbox-row suggested'
    row.style.setProperty('--workspace-color', workspace?.color ?? '')

    const where = document.createElement('button')
    where.className = 'inbox-where'
    where.title = 'Go to the pane that suggested it'
    where.disabled = !from
    const dot = document.createElement('span')
    dot.className = 'inbox-dot'
    const name = document.createElement('span')
    name.className = 'inbox-where__name'
    name.textContent = [workspace?.name, from && paneLabel(from)].filter(Boolean).join(' · ')
    where.append(dot, name)
    where.addEventListener('click', () => this.hooks.jumpToPane(task.workspaceId, task.paneId))

    const title = document.createElement('div')
    title.className = 'inbox-reason'
    title.textContent = task.title
    const text = document.createElement('div')
    text.className = 'inbox-task'
    text.textContent = task.task

    const actions = document.createElement('div')
    actions.className = 'inbox-actions'
    const button = (label: string, hint: string, run: () => void | Promise<void>, main = false): void => {
      const b = document.createElement('button')
      b.className = 'inbox-choice' + (main ? ' default' : '')
      b.textContent = label
      b.title = hint
      b.addEventListener('click', () => {
        const all = [...actions.querySelectorAll('button')]
        for (const other of all) other.disabled = true
        void Promise.resolve(run()).finally(() => {
          for (const other of all) other.disabled = false
        })
      })
      actions.appendChild(b)
    }
    // Over SSH there is a sign-in between the new tab and a prompt to type at.
    if (workspace?.shell !== 'ssh') {
      button('Start', 'The same kind of agent in a new tab of this workspace, in the same folder', () => this.hooks.startSuggested(task, 'tab'), true)
      button('Start in a worktree', 'On a new branch, in a folder of its own, so it cannot get in the way', () => this.hooks.startSuggested(task, 'worktree'))
    }
    if (from) button('Do it here', 'Type it into the agent that suggested it, for you to send', () => this.hooks.startSuggested(task, 'here'))
    button('Dismiss', 'Take it off the list', () => this.hooks.dismissSuggested(task))
    row.append(where, title, text, actions)
    return row
  }

  private row(entry: Entry): HTMLElement {
    const row = document.createElement('div')
    row.className = 'inbox-row'
    row.style.setProperty('--workspace-color', entry.workspaceColor)

    const where = document.createElement('button')
    where.className = 'inbox-where'
    where.title = 'Go to this pane'
    const dot = document.createElement('span')
    dot.className = 'inbox-dot'
    where.appendChild(dot)
    const name = document.createElement('span')
    name.className = 'inbox-where__name'
    name.textContent = `${entry.workspaceName} · ${entry.where}`
    where.appendChild(name)
    where.addEventListener('click', () =>
      this.hooks.jumpToPane(entry.workspaceId, entry.agent.paneId)
    )
    row.appendChild(where)

    const reason = document.createElement('div')
    reason.className = 'inbox-reason'
    reason.textContent = entry.agent.blockedReason || 'Waiting for you'
    row.appendChild(reason)

    const actions = document.createElement('div')
    actions.className = 'inbox-actions'
    // Only the choices the agent declared. We are a relay, not an interpreter:
    // the agent said which answers it accepts and what each one sends, and
    // inventing a button here would mean guessing at somebody else's prompt.
    for (const choice of entry.agent.choices) {
      const button = document.createElement('button')
      button.className = 'inbox-choice' + (choice.isDefault ? ' default' : '')
      button.textContent = choice.label
      button.addEventListener('click', () => {
        void backend().agent.answer(entry.agent.paneId, choice.id)
      })
      actions.appendChild(button)
    }
    if (!entry.agent.choices.length) {
      const note = document.createElement('span')
      note.className = 'inbox-note'
      // Knowing *which* pane is stuck is most of the value even when the only
      // way to answer is to go and type into it.
      note.textContent = 'No preset answers — open the pane to reply'
      actions.appendChild(note)
    }
    if (entry.agent.answeredAt) {
      const sent = document.createElement('span')
      sent.className = 'inbox-sent'
      // The agent clears its own blocked state; until it does we only claim to
      // have delivered the answer, not that it worked.
      sent.textContent = 'answer sent'
      actions.appendChild(sent)
    }
    row.appendChild(actions)

    return row
  }

  dispose(): void {
    this.disposed = true
  }
}
