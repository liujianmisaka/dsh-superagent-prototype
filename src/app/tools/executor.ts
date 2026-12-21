/** Executor Session tools for reading ticket context, acknowledging requests, managing threads, handing back out-of-scope triggers, and reporting status. */
import { writeScoped } from '../../infra/scoped-write.ts'
import { z } from 'zod'
import { liveTicket, type EngineForExecutor, type Ticket } from '../../core/index.ts'
import { KV } from '../../kv.ts'
import { IM_WORDS } from '../../infra/text.ts'
import { claimPull, readPull } from '../../sources/github-pull.ts'
import type { SourceContext } from '../../sources/host.ts'
import { readResource, type ResourceHost } from '../resources.ts'
import type { Store } from '../store.ts'
import { reportRelay, threadFollowedNotice } from '../notices.ts'
import type { Sessions } from '../sessions.ts'
import { AcknowledgementSchema, readTool, tool, type Tool } from './tool.ts'

export interface ExecutorToolsHost {
  readonly engine: Pick<EngineForExecutor, 'report' | 'reply' | 'markUnrelated' | 'handback' | 'followForContext'>
  readonly store: Pick<Store, 'tickets' | 'replyStatus' | 'atomic'>
  readonly sessions: Pick<Sessions, 'relay' | 'notify'>
  readonly resources: ResourceHost
  localDelivery?(ticket: Ticket, head: string, summary: string): void
  /** GitHub Source context whose pull-request rules govern claiming a reported PR. */
  readonly github: SourceContext
  sendReplies(): Promise<void>
}

export function executorTools(host: ExecutorToolsHost, ticket: Ticket): Tool[] {
  const ticketId = ticket.id
  const binding = ticket.mandate.actor.source==='local' && host.resources.store.get(KV.workflows.binding(ticketId))
  return [
    ...binding && binding.scoped && binding.role.access==='write' && binding.input.task.contract==='code.v1' ? [tool({
      name:'orchestrator_write',
      description:'Commit one approved UTF-8 file in this isolated checkout. Use null to delete a regular file.',
      schema:z.strictObject({file:z.string(),content:z.string().max(500000).nullable()}),
      execute:async ({file,content},signal)=>{
        const current = host.store.tickets.get(ticketId)
        const execution = current?.execution
        if (!current || !execution || execution.mode!=='isolated' || !liveTicket(current)) throw new Error('Expected a live isolated ticket')
        const cwd = execution.directory
        const git = (...args:string[])=>host.resources.commands.withSignal(signal).git(['--literal-pathspecs',...args],cwd)
        if ((await git('branch','--show-current')).trim()!=='agent/'+execution.name) throw new Error('Unexpected branch')
        signal.throwIfAborted()
        writeScoped(cwd,binding.input.task.writes,file,content)
        await git('add','--',file)
        if ((await git('diff','--cached','--name-only','--',file)).trim())
          await git('-c','user.name=SuperAgent','-c','user.email=workflow@localhost','-c','core.hooksPath=.git/no-hooks',
            'commit','--no-gpg-sign','-m','Update '+file,'--',file)
        return {head:(await git('rev-parse','HEAD')).trim()}
      },
    })] : [],
    readTool('Read one page of a resource of this ticket that the resource parameter lists. Follow next_offset, and next_resource where a page names one.',
      true, (resource, offset, limit, signal) => readResource(host.resources, resource, offset, limit, ticketId, signal)),
    tool({
      name: 'orchestrator_ack',
      description: 'Acknowledge one original human request before substantial work, as the replies section says; it posts as a reply to that message.',
      schema: z.object({
        trigger_id: z.string(),
        text: AcknowledgementSchema.describe(`At most ${IM_WORDS} words; Markdown is supported.`),
      }).strict(),
      execute: async args => {
        const reply = host.engine.reply({ purpose: 'acknowledgement', ticketId, triggerId: args.trigger_id, text: args.text })
        if (reply.status !== 'sent') await host.sendReplies()
        return { trigger_id: args.trigger_id, acknowledgement: host.store.replyStatus(reply.id)!, reused: reply.reused }
      },
    }),
    tool({
      name: 'orchestrator_thread_unrelated',
      description: 'Stop following an attached thread that is not about this ticket, as the work section says; its own threads cannot be dropped.',
      schema: z.object({
        thread: z.string().min(1).describe('The thread key, which trigger/<id> of one of its messages shows as thread, such as feishu:<chat>:<root> or github:<number>.'),
        reason: z.string().trim().min(1).max(300).describe('One sentence on why the thread is not about this ticket.'),
      }).strict(),
      execute: async args => { host.engine.markUnrelated(ticketId, args.thread, args.reason); return { removed: true, thread: args.thread } },
    }),
    tool({
      name: 'orchestrator_thread_follow',
      description: 'Follow a related thread, such as an Issue or another PR, for context only.',
      schema: z.object({
        thread: z.string().describe('Thread key, such as github:<number>.'),
        reason: z.string().trim().min(1).max(300).describe('How it relates, in one sentence.'),
      }).strict(),
      execute: async args => host.store.atomic(() => {
        const at = args.thread.indexOf(':')
        if (at < 1 || at === args.thread.length - 1) throw new Error('A thread key is <source>:<id>, such as github:<number>')
        const followed = host.engine.followForContext(ticketId, { source: args.thread.slice(0, at), id: args.thread.slice(at + 1) })
        if (followed) host.sessions.notify(...threadFollowedNotice(ticketId, args.thread, args.reason))
        return { followed, thread: args.thread }
      }),
    }),
    tool({
      name: 'orchestrator_trigger_handback',
      description: 'Hand back a message that asks for work beyond this ticket or for another one, for a fresh assessment; once per message. queued is false while another ticket still decides it, and for a message that was never this ticket\'s to decide, such as a bot\'s, which is assessed without it.',
      schema: z.object({
        trigger_id: z.string().min(1),
        reason: z.string().trim().min(1).max(300).describe('One sentence on what it asks for beyond this ticket.'),
      }).strict(),
      execute: async args => ({ trigger_id: args.trigger_id, queued: host.engine.handback(ticketId, args.trigger_id, args.reason) }),
    }),
    tool({
      name: 'orchestrator_report',
      description: 'Report progress, ready, blocked, failed or dropped, as the work and handoff sections say.',
      schema: z.object({
        state: z.enum(['progress', 'ready', 'blocked', 'failed', 'dropped']),
        summary: z.string().min(1),
        human_action: z.string().trim().min(1).max(1000).nullish().describe('One concrete question for a person, also with state=progress; omit to keep the pending one, null to clear it.'),
        question_for_trigger_id: z.string().optional().describe('With human_action: the human message that raised the question, which is asked where that person wrote.'),
        pr_number: !host.github.deployment.github ? z.null().optional() : z.number().int().positive().nullish().describe(`The ticket's PR: its source PR, or one by ${host.github.deployment.github.login} from a branch named after this ticket (DSH_SUPERAGENT_NAME).`),
        reply_to_trigger_id: z.string().optional().describe('The explicit human question this report answers; never for ordinary progress.'),
      }).strict(),
      execute: async (args, signal) => {
        const current = host.store.tickets.get(ticketId)
        if (!current || !liveTicket(current)) throw new Error('Ticket ended (PR was closed or work finished); do not resume it')
        let head: string | undefined
        if (host.localDelivery && args.state === 'ready') {
          const execution = current.execution!
          const git = async (...args: string[]) => (await host.resources.commands.withSignal(signal).git(args, execution.directory)).trim()
          if (execution.mode !== 'read-only') {
            const expected = execution.mode === 'in-place' ? execution.branch : 'agent/' + execution.name
            if (!expected || await git('branch', '--show-current') !== expected) throw new Error('Restore the ticket branch before reporting ready')
            if (await git('status', '--porcelain')) throw new Error('Commit the ticket changes before reporting ready')
          }
          head = await git('rev-parse', 'HEAD')
          if (execution.mode === 'in-place') {
            const base = host.resources.store.triggers.get(current.origin.triggerId)?.meta.localBase
            if (typeof base !== 'string') throw new Error('Missing approved base')
            await git('merge-base', '--is-ancestor', base, head)
          }
        }
        const pull = args.pr_number != null ? await readPull(host.github, args.pr_number, signal) : undefined
        // Claim the PR, record the report, and queue the relay atomically so a rejected PR claim or invalid report leaves no partial state, and ordinary ticket reports always reach the main Session.
        return host.store.atomic(() => {
          if (head && host.store.tickets.get(ticketId)?.assignments.at(-1)?.id !== current.assignments.at(-1)?.id) throw new Error('Assignment changed during verification')
          const refused = pull && claimPull(host.github, ticketId, pull)
          if (refused) throw new Error(refused)
          const report = { state: args.state, summary: args.summary, ...(args.human_action !== undefined ? { question: args.human_action } : {}),
            ...(args.question_for_trigger_id ? { askedBy: args.question_for_trigger_id } : {}),
            ...(args.reply_to_trigger_id ? { answers: args.reply_to_trigger_id } : {}) }
          const updated = host.engine.report(ticketId, report)
          if (head) host.localDelivery?.(current, head, args.summary)
          // Workflow results are consumed directly by the DAG and have no external reply channel.
          const relay = host.localDelivery && host.resources.store.get(KV.workflows.binding(ticketId)) ? undefined : reportRelay(updated, report)
          if (relay) host.sessions.relay(relay.id, relay.text)
          const notification = relay ? 'orchestrator' : 'internal_only'
          return { reported: true, notification, ...(updated.attention ? { attention: updated.attention } : {}) }
        })
      },
    }),
  ]
}
