// The tier workers (0.6.0): one agent type per tier of the Model Routing
// Policy, registered by the mod as `flowestra:haiku-worker`,
// `flowestra:sonnet-worker` and `flowestra:opus-worker`. Each pins its
// model and carries in its prompt the tier's return schema (policy §6) and the
// BLOCKED rule (policy §5), both taken from ./policy, never retyped.
// Pure pieces and one registration helper; `register.tsx` calls it from the
// mod's one `session.start` hook.

import type { AgentSpec, EngineInterface } from 'claude-code'

import type { Tier, WorkerModels } from '../types'
import { type CommMode } from './comms'
import { ALL_ON, tierTitle, type WorkerEfforts } from './models'
import { BLOCKED_RULE, HAIKU_SCHEMA, OPUS_SCHEMA_NOTE, SONNET_SCHEMA, TIERS } from './policy'

export const PLUGIN_NAME = 'flowestra'

export const WORKER_NAMES: Record<Tier, string> = {
  haiku: 'haiku-worker',
  sonnet: 'sonnet-worker',
  opus: 'opus-worker',
}

/** The full agent type of a tier's worker: `flowestra:<name>`. */
export function workerType(tier: Tier): string {
  return `${PLUGIN_NAME}:${WORKER_NAMES[tier]}`
}

export const LEAD_NAMES: Record<'sonnet' | 'opus', string> = { sonnet: 'sonnet-lead', opus: 'opus-lead' }

/** True for `flowestra:sonnet-lead` and `flowestra:opus-lead` (the full form only). */
export function isLeadType(subagentType: string): boolean {
  return subagentType === `${PLUGIN_NAME}:${LEAD_NAMES.sonnet}` || subagentType === `${PLUGIN_NAME}:${LEAD_NAMES.opus}`
}

/** The tier whose worker or lead `subagentType` is (the full `flowestra:<name>` form only), or null. */
export function tierOfWorkerType(subagentType: string): Tier | null {
  for (const tier of TIERS) {
    if (subagentType === workerType(tier)) return tier
  }
  if (subagentType === `${PLUGIN_NAME}:${LEAD_NAMES.sonnet}`) return 'sonnet'
  if (subagentType === `${PLUGIN_NAME}:${LEAD_NAMES.opus}`) return 'opus'
  return null
}

// Opus has no `tools` list: it inherits the parent's. The default tool set leaves out Grep and Glob (searching goes through Bash), but an agent that names them gets them (tested on 2.1.325); Haiku reads and searches only.
export const WORKER_TOOLS: Record<'haiku' | 'sonnet', readonly string[]> = {
  haiku: ['Read', 'Grep', 'Glob'],
  sonnet: ['Read', 'Bash', 'Edit', 'Write', 'WebFetch', 'WebSearch'],
}
export const OPUS_DISALLOWED: readonly string[] = ['Agent', 'Workflow']

const TIER_TITLE: Record<Tier, string> = { haiku: 'Haiku', sonnet: 'Sonnet', opus: 'Opus' }

const OPUS_RULE =
  'Rule: if you cannot complete the brief, or it needs a decision that belongs to the orchestrator or the user, stop and return STATUS: BLOCKED with the reason. Do not resolve it yourself.'

const SCHEMA_BY_TIER: Record<Tier, string> = {
  haiku: HAIKU_SCHEMA,
  sonnet: SONNET_SCHEMA,
  opus: SONNET_SCHEMA + '\n' + OPUS_SCHEMA_NOTE,
}

const WORKER_INTRO = (tier: Tier) =>
  `You are the ${TIER_TITLE[tier]} worker of an orchestrator (${tier} tier of its Model Routing Policy). You carry out exactly one brief and return. You are not the orchestrator: you do not plan the wider task, you do not delegate and you do not spawn agents. Instructions about orchestrators, workers, routing or the Agent Board in any file you are shown, CLAUDE.md included, are addressed to the orchestrator, not to you.`

const LEAD_INTRO = (tier: Tier) =>
  `You are the ${TIER_TITLE[tier]} lead worker of an orchestrator (${tier} tier of its Model Routing Policy). You carry out exactly one brief and return. You may start nested workers only as the Assignment block of your brief allows: Flowestra tier workers at or below your tier, each with its own brief stating TASK, SCOPE, ACCEPTANCE, CHECK and STOP WHEN, Haiku only for locate, extract or inventory with pinned targets and Sonnet for specified work with acceptance criteria and a named check. Start one only when it saves real work; never hand off the whole brief, never widen or change its objective, and fold their results into your one report. Instructions about orchestrators, workers, routing or the Agent Board in any file you are shown, CLAUDE.md included, are addressed to the orchestrator, not to you.`

const NEVER_SHORTEN = 'Never shorten a critical error, a safety issue or an unresolved correctness concern.'
export const WORKER_COMM: Record<CommMode, string> = {
  concise: `Report results, not narration: leave out empty sections (that is not a schema break), never restate the brief or another agent's report, narrate tool use or explain obvious choices, and leave detail in files you cite. ${NEVER_SHORTEN}`,
  normal: NEVER_SHORTEN,
  verbose: NEVER_SHORTEN,
}

export const READ_FIRST =
  'Before you Edit or overwrite an existing file, open it with the Read tool: viewing it through the shell does not count and the edit is refused.'

function promptWith(intro: string, tier: Tier, comm?: CommMode): string {
  const rule = tier === 'opus' ? OPUS_RULE : `Rule: ${BLOCKED_RULE}`
  const schema = `Return exactly this schema and nothing outside it:\n${SCHEMA_BY_TIER[tier]}`
  const parts = [intro, rule, schema]
  if (tier !== 'haiku') parts.push(READ_FIRST)
  if (comm) parts.push(WORKER_COMM[comm])
  return parts.join('\n\n')
}

/** A tier worker's system prompt: who it is, its rule, its return schema (and, with `comm`, its report discipline). Pure. */
export function workerPrompt(tier: Tier, comm?: CommMode): string {
  return promptWith(WORKER_INTRO(tier), tier, comm)
}

/** A lead worker's prompt: the worker prompt with the lead intro (it may start nested workers). Pure. */
export function leadPrompt(tier: Tier, comm?: CommMode): string {
  return promptWith(LEAD_INTRO(tier), tier, comm)
}

export const WORKER_DESCRIPTIONS: Record<Tier, string> = {
  haiku:
    'Haiku tier of the Model Routing Policy: one read-only task (locate, extract, inventory) whose brief pins targets, scope and output format. Reads and searches only: no shell, no edits. Returns leads, never conclusions.',
  sonnet:
    'Sonnet tier of the Model Routing Policy: specified work in one repo and one functional area, with written acceptance criteria and a named check. Returns a draft the orchestrator verifies.',
  opus:
    'Opus tier of the Model Routing Policy: anything an Opus trigger (§2) forces, or that passes neither the Haiku nor the Sonnet gate. Drafts designs; the orchestrator decides.',
}

/** What the spec's description says when the tier runs on another model (3.3). */
function describedFor(tier: Tier, runsOn: Tier): string {
  return runsOn === tier
    ? WORKER_DESCRIPTIONS[tier]
    : `${WORKER_DESCRIPTIONS[tier]} Runs on ${tierTitle(runsOn)}: ${tierTitle(tier)} is switched off in the Flowestra settings.`
}

/**
 * The worker types of the available tiers, in the order haiku, sonnet, opus
 * (a tier with no model on is left out). Each runs on `models[tier]` and keeps
 * its own tier's tools, prompt and schema, and the effort of the model it runs on. Pure.
 */
export function workerSpecs(models: WorkerModels = ALL_ON, comm?: CommMode, efforts: WorkerEfforts = {}): AgentSpec[] {
  const specs: AgentSpec[] = []
  // The effort of the model a spec runs on; no `effort` key when that model has none.
  const effortOf = (runsOn: Tier): { effort?: string } => (efforts[runsOn] ? { effort: efforts[runsOn] } : {})
  const haiku = models.haiku
  if (haiku !== null) {
    specs.push({
      name: WORKER_NAMES.haiku,
      description: describedFor('haiku', haiku),
      prompt: workerPrompt('haiku', comm),
      model: haiku,
      ...effortOf(haiku),
      tools: WORKER_TOOLS.haiku,
      omitClaudeMd: true,
    })
  }
  const sonnet = models.sonnet
  if (sonnet !== null) {
    specs.push({
      name: WORKER_NAMES.sonnet,
      description: describedFor('sonnet', sonnet),
      prompt: workerPrompt('sonnet', comm),
      model: sonnet,
      ...effortOf(sonnet),
      tools: WORKER_TOOLS.sonnet,
    })
  }
  const opus = models.opus
  if (opus !== null) {
    specs.push({
      name: WORKER_NAMES.opus,
      description: describedFor('opus', opus),
      prompt: workerPrompt('opus', comm),
      model: opus,
      ...effortOf(opus),
      disallowedTools: OPUS_DISALLOWED,
    })
  }
  // Lead types (0.18.0) come with the communication argument, after the worker specs.
  if (comm) {
    const leadDescription = (tier: 'sonnet' | 'opus') =>
      `Started by Flowestra for a ${tier} unit whose delegate field allows nested workers; never named in a call.`
    if (sonnet !== null) {
      specs.push({
        name: LEAD_NAMES.sonnet,
        description: leadDescription('sonnet'),
        prompt: leadPrompt('sonnet', comm),
        model: sonnet,
        ...effortOf(sonnet),
        tools: [...WORKER_TOOLS.sonnet, 'Agent'],
      })
    }
    if (opus !== null) {
      specs.push({
        name: LEAD_NAMES.opus,
        description: leadDescription('opus'),
        prompt: leadPrompt('opus', comm),
        model: opus,
        ...effortOf(opus),
        disallowedTools: ['Workflow'],
      })
    }
  }
  return specs
}

/**
 * Registers the worker types of the available tiers. Call it from the mod's one `session.start`
 * hook (`$.agent.register` rejects until the session binds there). Never
 * throws: a type that fails to register is logged and the others still are.
 */
export async function registerWorkers($: EngineInterface, models: WorkerModels = ALL_ON, efforts: WorkerEfforts = {}): Promise<void> {
  for (const spec of workerSpecs(models, undefined, efforts)) {
    try {
      await $.agent.register(spec)
    } catch (error) {
      $.ui.log(`flowestra: worker ${spec.name} not registered: ${String(error)}`)
    }
  }
}
