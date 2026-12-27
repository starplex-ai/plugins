import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { Focus } from '../types'

const SERVER = 'starplex'
const REF = /\b([A-Z][A-Z0-9]*-[1-9][0-9]*)\b/g
// "item 503", "ticket 503" or "goal 422": a number the person named as one of this
// project's items, which takes the project's prefix. A bare number never
// counts: prompts also carry pull request, line and port numbers.
const WORDED = /\b(?:item|ticket|goal)\s*#?([1-9][0-9]*)\b/gi
// Starplex is read when something may have changed it: the session starting,
// a turn ending or the person coming back to the prompt. Nothing reads it just
// because time has passed: a timed read in every open session would keep asking
// Starplex for answers nobody is there to see.
// How old a read has to be before the person's typing reads again.
const RETURN_MS = 60_000
// How often the strip is drawn again, which reads nothing: its failure line
// says how long ago the read failed, and a drawing is reused until something
// invalidates it.
const REDRAW_MS = 60_000
// The most rows one read of a list returns; a longer list is paged.
const PAGE = 200
// A session name this mod may replace, besides the one it remembers writing
// last: a name of its own present shape, or of the shape it wrote before, in
// Starplex's default words. Anything else is the person's, however much it looks
// like a name of this mod's: "SP-1371 integration" and "1371 | my notes" stay.
const NAMED = '[A-Z][A-Z0-9]*-[1-9][0-9]*'
const OUR_NAME = new RegExp(
  [
    // A dot or a circle, the ref and at most an arrow.
    `^[·○◎●] ${NAMED}(?: [↓↑⇈])?$`,
    // A square always carries a word, which a project's own labels can make anything.
    `^□ ${NAMED} .+$`,
    // The earlier names: the ref and one of the words Starplex's default labels gave.
    `^${NAMED} (?:(?:Focused|Broad|Strategic) goal|Goal|Delivery plan|Report|(?:RCA|Incident|Audit|Groom|QA|Review) report|Feature|Chore|Reference|Support|Package|Job|Component|Journey|Guardrail)$`,
  ].join('|'),
)

const focus = atom({ plugin: 'starplex-session', key: 'focus' } as const, null)
const pinned = atom({ plugin: 'starplex-session', key: 'pinned' } as const, false)
const titled = atom({ plugin: 'starplex-session', key: 'titled' } as const, null)
// The ref /item was last asked to name the session after, which the next
// prompt's hook sets once, even over a name the person gave it.
const nameAsked = atom({ plugin: 'starplex-session', key: 'nameAsked' } as const, null)
// The refs whose failed read has been toasted, until a read of one of them works.
const toasted = atom({ plugin: 'starplex-session', key: 'toasted' } as const, [])
// Why the agent's replies of each read tool cannot be reused, until one parses.
const drift = atom({ plugin: 'starplex-session', key: 'drift' } as const, {})
// Whether this session has toasted that its agent's replies cannot be reused.
const drifted = atom({ plugin: 'starplex-session', key: 'drifted' } as const, false)

// A get_ or list_ tool that names an item by ref reads that item. Search names
// no item by ref, and a write is not a read.
const READS = /^mcp__starplex__(get|list)_/
// Every other tool of Starplex may change it, whatever its name says, so each
// one ends the agent's reads being reusable: writing, closing, linking and
// editing alike.
const CHANGES = /^mcp__starplex__(?!(get_|list_|search$))/

type $ = EngineInterface
type Json = Record<string, any>

// A session is a person's when something draws it. A -p run or an Agent SDK
// host, which is how commissioned actors are started, draws nothing, and
// there the mod does nothing at all: no name, no strip, no record or model call.
let person: Promise<boolean> | null = null
function isPerson($: $): Promise<boolean> {
  person ??= $.session.surfaces().then(s => s.length > 0, () => false)
  return person
}

// Use the launcher's server selection: a machine setting takes precedence,
// and a project web entry remains a fallback for older configurations.
let origin: Promise<string | null> | null = null
function serverOrigin(value: unknown): string | null {
  if (typeof value !== 'string') return null
  try {
    const url = new URL(value)
    return ['http:', 'https:'].includes(url.protocol) ? url.origin : null
  } catch { return null }
}
function viewerOrigin($: $): Promise<string | null> {
  origin ??= (async () => {
    let settings: Json | null = null
    try {
      const home = await $.env.get('HOME')
      if (home) settings = JSON.parse(await $.fs.read(`${home}/.config/starplex/config.json`))
    } catch {}
    if (settings && typeof settings === 'object' && !Array.isArray(settings) && Object.hasOwn(settings, 'server')) return serverOrigin(settings.server)
    try {
      const mcp = JSON.parse(await $.fs.read(`${await $.session.root()}/.mcp.json`))
      return serverOrigin(mcp?.mcpServers?.[SERVER]?.url)
    } catch {
      return null
    }
  })()
  return origin
}

// The project's ref prefix, and the organization its items are in, so "item 503"
// can name one. The mod is copied between projects, so neither is written here:
// they come from Starplex's items naming this checkout's GitHub repository.
type Prefix = { prefix: string; organization: string }
let prefixed: Prefix | null = null
let looking: Promise<Prefix | null> | null = null

// An answer is kept for the session; a failed or empty one is not, so the next
// prompt naming an item by number asks again.
function projectPrefix($: $): Promise<Prefix | null> {
  if (prefixed) return Promise.resolve(prefixed)
  looking ??= lookUp($).then(
    p => ((prefixed = p), (looking = null), p),
    () => ((looking = null), null),
  )
  return looking
}

// Open items first, and closed ones only when no organization has an open one, one
// page each. A prefix is taken only when every row read shares it in one
// organization: a repository two projects name gives none.
async function lookUp($: $): Promise<Prefix | null> {
  const repository = await originRepository($)
  if (!repository) return null
  for (const closed of [false, true]) {
    const got = await ask($, 'list_items', { repository, type: ['feature', 'chore', 'package'], limit: PAGE, ...(closed ? { closure: ['closed'] } : {}) })
    if (isFailure(got)) return null
    const rows = listedRefs(got)
    if (!rows) return null
    if (rows.length === 0) continue
    const found = new Set(rows.map(r => JSON.stringify([r.ref.replace(/-[1-9][0-9]*$/, ''), r.organization])))
    if (found.size !== 1) return null
    const [prefix, organization] = JSON.parse([...found][0]!) as [string, string]
    return { prefix, organization }
  }
  return null
}

// A listing answers per organization when the grant reaches several, or as one
// organization's page; each row's ref with the organization it is in. Null for a reply of
// neither shape.
function listedRefs(got: Json): { ref: string; organization: string }[] | null {
  const pages: Json[] = Array.isArray(got.organizations) ? got.organizations : [got]
  const rows: { ref: string; organization: string }[] = []
  for (const page of pages) {
    if (!Array.isArray(page?.items)) return null
    for (const t of page.items) {
      const organization = typeof t?.organization === 'string' ? t.organization : page.organization
      if (typeof t?.ref !== 'string' || !REF_WHOLE.test(t.ref) || typeof organization !== 'string') return null
      rows.push({ ref: t.ref, organization })
    }
  }
  return rows
}
const REF_WHOLE = /^[A-Z][A-Z0-9]*-[1-9][0-9]*$/

// The owner/name of the GitHub repository the checkout's origin names.
async function originRepository($: $): Promise<string | null> {
  const config = await gitConfig($, await $.session.root())
  const section = config && /\[remote "origin"\]([^[]*)/.exec(config)?.[1]
  const url = section && /^\s*url\s*=\s*(\S+)/m.exec(section)?.[1]
  const named = url && /github\.com[:/]([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/.exec(url)
  return named ? `${named[1]}/${named[2]}` : null
}

// A linked worktree's .git is a file naming its own administration directory,
// whose commondir names the shared one that holds the config.
async function gitConfig($: $, root: string): Promise<string | null> {
  try {
    return await $.fs.read(`${root}/.git/config`)
  } catch {}
  try {
    const admin = /^gitdir:\s*(.+)$/m.exec(await $.fs.read(`${root}/.git`))?.[1]?.trim()
    if (!admin) return null
    const own = admin.startsWith('/') ? admin : `${root}/${admin}`
    const common = (await $.fs.read(`${own}/commondir`)).trim()
    return await $.fs.read(`${common.startsWith('/') ? common : `${own}/${common}`}/config`)
  } catch {
    return null
  }
}

// The refs a prompt names, in the order it names them, each with the organization to
// read it in where one is known. An item named by number takes the project's
// prefix, or failing that the focus's, and is skipped when there is neither.
async function namedRefs($: $, text: string): Promise<{ ref: string; organization: string | null }[]> {
  const found: { at: number; ref: string; organization: string | null }[] = []
  for (const m of text.matchAll(REF)) if (m[1]) found.push({ at: m.index ?? 0, ref: m[1], organization: null })
  const worded = [...text.matchAll(WORDED)]
  if (worded.length > 0) {
    const f = await read($, focus)
    const by = (await projectPrefix($)) ?? (f?.organization ? { prefix: f.ref.replace(/-[1-9][0-9]*$/, ''), organization: f.organization } : null)
    if (by) for (const m of worded) found.push({ at: m.index ?? 0, ref: `${by.prefix}-${m[1]}`, organization: by.organization })
  }
  return found.sort((a, b) => a.at - b.at).map(({ ref, organization }) => ({ ref, organization }))
}

// Why a read gave no contents. `notFound` is set only when Starplex answered
// that the ref does not exist: the one failure that is an answer, not a fault.
type Failure = { reason: string; notFound: boolean }
const UNREADABLE = 'unreadable reply'
const isFailure = (got: unknown): got is Failure => typeof got === 'object' && got !== null && 'notFound' in got

// One line, at most 160 characters, for the strip and the command to print.
function oneLine(text: unknown): string {
  const line = typeof text === 'string' ? text.replace(/\s+/g, ' ').trim() : ''
  if (line === '') return UNREADABLE
  const chars = [...line]
  return chars.length > 160 ? `${chars.slice(0, 159).join('')}…` : line
}

// Starplex answers on two channels: the object in structuredContent, where
// the connection negotiated it, and text for a reader. The object is read
// first; text is parsed only when no object came, as on a connection whose
// protocol carries the object as JSON text. A call the connection refuses
// before Starplex answers throws, and the reason it gives is kept.
async function ask($: $, tool: string, args: Json): Promise<Json | Failure> {
  let r: Json
  try {
    r = await $.mcp.call(SERVER, tool, args)
  } catch (e) {
    return { reason: oneLine(e instanceof Error ? e.message : String(e)), notFound: false }
  }
  const block = r.content?.find((c: Json) => c.type === 'text') as Json | undefined
  if (r.isError) {
    const text = block?.text
    return { reason: oneLine(text), notFound: typeof text === 'string' && text.startsWith('not_found: ') }
  }
  if (r.structuredContent !== null && typeof r.structuredContent === 'object') return r.structuredContent as Json
  try {
    const parsed = JSON.parse(block?.text)
    if (typeof parsed === 'object' && parsed !== null) return parsed
  } catch {}
  return { reason: UNREADABLE, notFound: false }
}

// The contents the item read is taken for, field by field: every field the strip
// is built from, with its type. Starplex's own types promise nothing to this mod,
// so a field missing or of another type is a change of format, named by its
// path, and never read as an empty value: a label without its group would
// otherwise show as no priority. An empty list is a value. Each check answers
// the first field that fails, or null.
type Check = (got: Json) => string | null
const kinds = {
  string: (v: unknown) => typeof v === 'string',
  number: (v: unknown) => typeof v === 'number',
  object: (v: unknown) => typeof v === 'object' && v !== null && !Array.isArray(v),
}
function fields(got: unknown, at: string, wanted: Record<string, keyof typeof kinds>): string | null {
  if (!kinds.object(got)) return `${at || 'reply'} is not an object`
  for (const [name, kind] of Object.entries(wanted)) {
    if (!kinds[kind]((got as Json)[name])) return `${at ? `${at}.` : ''}${name} is not ${kind === 'object' ? 'an' : 'a'} ${kind}`
  }
  return null
}
function each(list: unknown, at: string, check: (item: unknown, at: string) => string | null): string | null {
  if (!Array.isArray(list)) return `${at} is not a list`
  for (const [i, item] of list.entries()) {
    const fault = check(item, `${at}.${i}`)
    if (fault) return fault
  }
  return null
}
const labelsFault = (labels: unknown, at: string) =>
  each(labels, at, (l, at) =>
    fields(l, at, { group: 'string', value: 'string' }) ??
    ((l as Json).integer_value === undefined || kinds.number((l as Json).integer_value) ? null : `${at}.integer_value is not a number`))
const itemFault: Check = got =>
  fields(got, '', { organization: 'string', item: 'object' }) ??
  fields(got.item, 'item', { ref: 'string', type: 'string', title: 'string' }) ??
  labelsFault(got.item.labels, 'item.labels')

// Every read the mod makes goes through here and names its item by ref. Only a
// reply that holds the contents the read is taken for is a success, and only a
// success lifts that item's refused-toast memo, as a read the model makes does.
async function call($: $, tool: string, args: Json, check: Check): Promise<Json | Failure> {
  const got = await ask($, tool, args)
  if (isFailure(got)) return got
  const fault = check(got)
  if (fault) return { reason: `${UNREADABLE}: ${fault}`, notFound: false }
  if (typeof args.ref === 'string') await reached($, args.ref)
  return got
}


// A read running beside a write may answer from before the write commits, and
// working out which replies a write touched goes stale unnoticed, so a write
// ends every reply kept before it: none is reusable while one is out, nor any
// whose call started before the last one ended, whatever either's outcome. A
// read the mod makes afresh draws the same line, so an older reply cannot put
// back what it replaced. Moments are counted rather than timed, so two calls
// can never start at the same one.
let moment = 0
let line = 0
let writing = 0
// Whether the session wrote to Starplex since the last turn's end.
let wrote = false
let copy: Kept[] = []

// What the agent read from Starplex during the turn, kept so the strip need
// not read it again. `at` is when its call started, on the counter above.
type Kept = { at: number; organization: string; ref: string; got: Json }

const reusable = (k: Kept) => writing === 0 && k.at > line

// Where a load may take its read from instead of Starplex: the replies kept,
// for the focus's organization as its last read named it, which a ref alone cannot
// tell apart. An adoption that cannot take its own reply reads afresh.
type Reuse = { kept: Kept[]; organization: string | null; adopting: boolean }

// The newest reusable reply of the item. A reply carrying more fields than the
// strip takes is reused all the same.
function reused(use: Reuse | null, organization: string | null, ref: string): Json | null {
  if (!use || use.organization === null || use.organization !== organization) return null
  for (let i = use.kept.length - 1; i >= 0; i--) {
    const k = use.kept[i]!
    if (reusable(k) && k.organization === organization && k.ref === ref) return k.got
  }
  return null
}

// Claude Code puts a notice in place of a reply too large for the model. The
// reply was of the format expected and only its size was too much, so it is
// not a change of format: the strip reads that part itself.
const OVERSIZED = /^Error: result \([0-9,]+ characters\) exceeds maximum allowed tokens\./

// Starplex's object as a tool hook is handed it: as JSON text, or as the object.
function objectOf(result: unknown): Json | 'oversized' | string {
  if (typeof result === 'string') {
    if (OVERSIZED.test(result)) return 'oversized'
    try {
      const parsed = JSON.parse(result)
      if (kinds.object(parsed)) return parsed
    } catch {}
    return 'reply is not JSON'
  }
  return kinds.object(result) ? (result as Json) : `reply is a ${Array.isArray(result) ? 'list' : typeof result}`
}



// The one read of the agent's that is kept, and the key its drift is held under.
const KEPT_TOOL = 'get_item'

// Keeps a read the agent made, if its reply has the format the strip is built
// from. One that has not is said on the strip and, once a session, in a toast:
// the strip goes on reading Starplex itself, so it stays right and only the
// saving is lost, visibly.
async function keep($: $, result: unknown, at: number): Promise<Kept | null> {
  const got = objectOf(result)
  if (got === 'oversized') return null
  const fault = typeof got === 'string' ? got : itemFault(got)
  if (typeof got === 'string' || fault !== null) {
    const reason = fault ?? String(got)
    await update($, drift, d => ({ ...d, [KEPT_TOOL]: reason }))
    // Decided inside the update that sets it, which retries on a concurrent
    // write: replies read side by side would otherwise each see it unset.
    let first = false
    await update($, drifted, was => {
      first = !was
      return true
    })
    if (first) {
      $.ui.toast(`Starplex: the agent's ${KEPT_TOOL} replies cannot be reused, their format changed (${reason}); the strip reads Starplex itself.`)
    }
    return null
  }
  if ((await read($, drift))[KEPT_TOOL] !== undefined) await update($, drift, ({ [KEPT_TOOL]: _, ...rest }) => rest)
  const k: Kept = { at, organization: got.organization, ref: got.item.ref, got }
  copy = [...copy.filter(reusable), k]
  return k
}

// The highest label of a one-of group; a damaged item can hold several, and
// the highest is shown, as Starplex sorts it.
function heldLabel(labels: unknown, group: string): Json | null {
  const held = (labels as Json[])
    .filter(l => l.group === group && typeof l.value === 'string')
    .sort((a, b) => (b.integer_value ?? 0) - (a.integer_value ?? 0))
  return held[0] ?? null
}
const labelOf = (labels: unknown, group: string): string | null => heldLabel(labels, group)?.value ?? null

// The strip's contents, read from the item's reply: the first reply of a load
// names the organization, and only replies of that organization are reused.
// A load whose reply is the agent's takes it as it is, and one with none
// reads the item afresh and draws the line below it.
async function load($: $, ref: string, use: Reuse | null = null, organizationOf: string | null = null): Promise<Focus | Failure> {
  // A read afresh draws the line, so a reply started before it cannot stand
  // beside what it read. That includes an adoption whose own reply cannot be
  // taken: an item the agent read after a write, but before the read here,
  // is older than it. A turn's end spends its replies instead.
  const taken = reused(use, use?.organization ?? null, ref)
  if (!taken && use?.adopting) use = null
  if (!use) line = ++moment
  const got = taken ?? (await call($, 'get_item', { ref, view: 'summary', ...(organizationOf ? { organization: organizationOf } : {}) }, itemFault))
  if (isFailure(got)) return got
  const t = got.item
  const organization: string = got.organization
  return {
    ref: t.ref,
    priority: labelOf(t.labels, 'priority'),
    title: t.title,
    ...markOf(t.type, t.labels),
    url: pageOf(await viewerOrigin($), organization, t.ref),
    organization,
    failed: null,
  }
}

function pageOf(site: string | null, organization: string, ref: string): string | null {
  return site ? `${site}/${encodeURIComponent(organization)}/items/${encodeURIComponent(ref)}` : null
}


const capitalized = (word: string) => word.charAt(0).toUpperCase() + word.slice(1)

// The icon before an item's ref and the word, if any, after it. A feature or a
// chore is a dot and a goal is a circle that grows with its scope, so neither
// needs a word. Every other item is a square followed by its word, because
// nothing else tells it apart. A goal's scope is read from its label's rank,
// 1 to 3, and not its name, which a project can change; a goal with no rank
// among those, or none, is a square like the rest.
const SCOPE_ICONS = ['○', '◎', '●']
type Mark = { icon: string; word: string | null }
function markOf(type: string, labels: unknown): Mark {
  if (type === 'feature' || type === 'chore') return { icon: '·', word: null }
  if (type === 'goal') {
    const icon = SCOPE_ICONS[(heldLabel(labels, 'goal-scope')?.integer_value ?? 0) - 1]
    return icon ? { icon, word: null } : { icon: '□', word: 'Goal' }
  }
  if (type === 'report') {
    const kind = labelOf(labels, 'report-kind')
    if (kind === 'delivery') return { icon: '□', word: 'Delivery plan' }
    if (!kind) return { icon: '□', word: 'Report' }
    return { icon: '□', word: kind.length <= 3 ? kind.toUpperCase() : capitalized(kind) }
  }
  return { icon: '□', word: capitalized(type) }
}

// The mark of a focus. One stored by the version before this had no icon: it
// held whether the item was a goal and the words its name used, and those give
// the mark until the next refresh replaces the focus.
function markOfFocus(f: Focus): Mark {
  if (f.icon !== undefined) return { icon: f.icon, word: f.word ?? null }
  const words = f.kind ?? (f.isGoal ? 'Goal' : 'Item')
  if (words === 'Feature' || words === 'Chore') return { icon: '·', word: null }
  if (f.isGoal) {
    const icon = SCOPE_ICONS[['Focused goal', 'Broad goal', 'Strategic goal'].indexOf(words)]
    return icon ? { icon, word: null } : { icon: '□', word: 'Goal' }
  }
  return { icon: '□', word: words.replace(/(?<=.) report$/, '') }
}

// Only a low, high or urgent priority is drawn; it is found by the label's name.
const ARROWS = new Map([['low', '↓'], ['high', '↑'], ['urgent', '⇈']])
const arrowOf = (priority: string | null): string | null => ARROWS.get(priority ?? '') ?? null

// The session's name: icon, ref, then the word and the arrow if there are any.
function nameOf(f: Focus): string {
  const { icon, word } = markOfFocus(f)
  return [icon, f.ref, word, arrowOf(f.priority)].filter(part => part !== null).join(' ')
}

// Each choice a person makes (a prompt, /item <ref>, /item off) takes the
// next number when it is made, and applied holds the number of the latest one
// applied. A choice naming a ref is applied only once Starplex returns its
// item, and only if no choice made after it was applied first, so the latest
// choice that turns out to be an item wins whichever read finishes first, and a
// word that only looks like a ref (UTF-8) overtakes nothing. Every other read of
// the focus notes applied when it starts and is dropped if it moved.
let made = 0
let applied = 0
// The ref this module last wrote into the focus, or null once cleared;
// undefined until it writes one. A handler's read of the focus atom can show
// the focus as it stood when that handler began, so a prompt still reading its
// first ref would miss an older command landing meanwhile; this is shared
// between handlers the way applied is.
let inFocus: string | null | undefined

function choice(): number {
  return ++made
}

// A choice that reads nothing (pinning what is already in focus, clearing it)
// applies at once, so every choice made before it that is still out is stale.
function choose(mine = choice()) {
  if (mine > applied) applied = mine
}

// A named choice passes its number; a ref taken from the agent's read passes
// none, comes with that read's reply, which stands in for the strip's own read
// of it, its organization becoming the focus's, and applies only while nothing is in
// focus. Null means the choice was overtaken, or the read found a focus held.
async function adopt($: $, ref: string, mine: number | null, from: Kept | null = null, organization: string | null = null): Promise<Focus | Failure | null> {
  const seen = applied
  const f = await load($, ref, from && { kept: copy, organization: from.organization, adopting: true }, organization)
  if (isFailure(f)) return f
  const before = (await read($, focus))?.ref
  const held = mine === null && (before || (await read($, pinned)))
  // Every read comes before the check, so nothing can apply between it and the write.
  if ((mine === null ? applied !== seen : applied > mine) || held) return null
  if (mine !== null) applied = mine
  inFocus = f.ref
  await update($, focus, () => f)
  // Writing the focus can let a later choice apply, /item off clearing the
  // pin among them, so the pin is set only while this choice is still the latest.
  if (mine !== null && applied === mine) await update($, pinned, () => true)
  lastRead = await $.clock.now()
  return f
}

// Whether the session has no Starplex connection at all, as in a project that
// does not use Starplex. Claude Code answers `unlisted` for a server it does not
// know of; one it lists that is off, signed out or failing answers otherwise,
// and so does a call that cannot be made, which leaves the failure to be told.
async function unconnected($: $): Promise<boolean> {
  try {
    const got = await $.mcp.connect(SERVER)
    return !got.isConnected && got.reason === 'unlisted'
  } catch {
    return false
  }
}

// A ref the person named that Starplex could not give. Not found stays silent,
// since words such as UTF-8 match the ref pattern, and so does every failure
// where there is no Starplex connection to answer it. Any other failure toasts
// once per ref until a read of it works, and only while nothing is in focus: a
// focus already on the strip is not interrupted by a toast about another ref.
async function tellOfFailure($: $, ref: string, got: Failure) {
  if (got.notFound || (await read($, focus)) || (await read($, toasted)).includes(ref)) return
  if (await unconnected($)) return
  await update($, toasted, refs => [...refs, ref])
  $.ui.toast(`Starplex could not read ${ref}: ${got.reason}`)
}

// A read of the ref that worked, so a later failure of it may toast again.
async function reached($: $, ref: string) {
  if ((await read($, toasted)).includes(ref)) await update($, toasted, refs => refs.filter(r => r !== ref))
}

// A refresh's answer is published only if no later one was published first.
let started = 0
let published = 0
// Refreshes run one after another, so Starplex is read one load at a time
// whatever mix of events asks for them.
let queue: Promise<void> = Promise.resolve()

// Only a turn's end hands it the agent's replies. Every other refresh fires
// because time has passed or something elsewhere changed, and reads afresh.
function refresh($: $, kept: Kept[] | null = null): Promise<void> {
  const order = ++started
  queue = queue.then(() => refreshNow($, order, kept), () => refreshNow($, order, kept))
  return queue
}

async function refreshNow($: $, order: number, kept: Kept[] | null) {
  const f = await read($, focus)
  if (!f) return
  const seen = applied
  // Read in the focus's organization: the same ref can name an item in another one.
  const fresh = await load($, f.ref, kept && { kept, organization: f.organization ?? null, adopting: false }, f.organization ?? null)
  // Every await comes before the guards, so nothing can change between them and the write.
  const at = isFailure(fresh) ? await stamp($) : ''
  const now = await read($, focus)
  if (seen !== applied || order < published || now?.ref !== f.ref) return
  published = order
  // A failed read keeps the last contents on the strip, which then says the read failed.
  const next = isFailure(fresh) ? { ...f, failed: { reason: fresh.reason, at } } : fresh
  await update($, focus, () => next)
  lastRead = await $.clock.now()
}

// When the strip was last refreshed, so typing reads at most once a minute.
let lastRead = 0

async function returned($: $) {
  if (!(await read($, focus))) return
  const now = await $.clock.now()
  if (now - lastRead < RETURN_MS) return
  lastRead = now
  void refresh($)
}

// A turn's end takes what the agent read during the turn, so no reply is
// carried into a later one. A turn that wrote nothing is read for at most once
// a minute, as the person's typing is; one that wrote always is.
async function ended($: $) {
  const kept = copy
  copy = []
  const changed = wrote
  wrote = false
  if (!changed) {
    const now = await $.clock.now()
    if (now - lastRead < RETURN_MS) return
    lastRead = now
  }
  void refresh($, kept)
}

// The strip's failure line says how long ago the read failed, so while a focus
// is on show it is drawn again each minute, reading nothing.
async function redraw($: $) {
  if (await read($, focus)) $.ui.invalidate('ui.render')
}

const stamp = async ($: $) => new Date(await $.clock.now()).toISOString()

function ago(iso: string, now: number): string {
  const minutes = Math.max(0, Math.round((now - Date.parse(iso)) / 60_000))
  return minutes < 60 ? `${minutes}m` : `${Math.floor(minutes / 60)}h${minutes % 60}m`
}



export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    if (!(await isPerson($))) return next(e)
    await $.command.register({
      name: 'item',
      description: 'Name this session after a Starplex item or goal: /item <ref> or /item off',
    })
    $.clock.every(REDRAW_MS, () => void redraw($))
    void refresh($)
    void projectPrefix($)
    return next(e)
  })

  on('command.run', { command: 'item' }, async ($, e) => {
    const arg = e.args.trim()
    if (arg === 'off') {
      choose()
      inFocus = null
      await update($, focus, () => null)
      await update($, pinned, () => false)
      await update($, nameAsked, () => null)
      return { text: 'Starplex focus cleared.' }
    }
    if (arg === '') {
      const f = await read($, focus)
      return { text: f ? `${nameOf(f)}  ${f.url ?? ''}`.trim() : 'No Starplex item in focus.' }
    }
    const f = await adopt($, arg.toUpperCase(), choice())
    if (isFailure(f)) {
      return { text: f.notFound ? `Starplex does not know ${arg}.` : `Could not read ${arg} from Starplex: ${f.reason}` }
    }
    if (f) {
      await update($, nameAsked, () => f.ref)
      return { text: `Focused on ${f.ref}. The session takes the name "${nameOf(f)}" with your next prompt.` }
    }
    // The item exists, but a choice made after this command was applied first.
    const now = (await read($, focus))?.ref
    return { text: `${arg.toUpperCase()} was not focused: a later choice was made while it was being read${now ? `, and ${now} is in focus` : ''}.` }
  })

  // Only the person's own words choose the focus. The engine stamps where a
  // prompt came from, so a peer session's message, a notification or another
  // plugin's prompt that mentions an item is never read as the person
  // choosing it. The choice is settled before next(e), which is where the
  // naming hook below runs.
  on('prompt.submit', async ($, e, next) => {
    if (!(await isPerson($))) return next(e)
    const kind = e.origin?.kind
    if ((kind === 'composer' || kind === 'bridge') && !(await read($, pinned))) {
      // The prompt is one choice however many refs it names: its refs are
      // tried in order, and once a choice made after it has been applied, no
      // further ref in it is read.
      const mine = choice()
      for (const { ref, organization } of await namedRefs($, e.text)) {
        // Taken afresh for each ref: an older choice can change the focus while
        // an earlier ref of this prompt is being read.
        const current = inFocus !== undefined ? inFocus : (await read($, focus))?.ref
        if (applied > mine) break
        // Naming the item already in focus pins it as it is.
        if (ref === current) {
          choose(mine)
          await update($, pinned, () => true)
          break
        }
        const f = await adopt($, ref, mine, null, organization)
        // A failed read that lands after a later choice raises nothing.
        if (!isFailure(f) || applied > mine) break
        await tellOfFailure($, ref, f)
      }
    }
    return next(e)
  })

  // The session name can only be set from a classic hook, so whatever is in
  // focus once the prompt's choice is settled names the session here. The
  // engine's session_title holds a name set by a person, a host or this hook,
  // and never one it generated, so a current name not of this mod's shape is
  // the person's and stays, unless they asked for the item with /item. The
  // name this mod last wrote is its own whatever its shape; the shape covers a
  // session whose memory of that is gone, so a name of an earlier format in a
  // resumed session is still this mod's to replace.
  on('classic.UserPromptSubmit', async ($, e, next) => {
    if (!(await isPerson($))) return next(e)
    const result = await next(e)
    const f = await read($, focus)
    if (!f) return result
    const title = nameOf(f)
    const asked = await read($, nameAsked)
    if (asked !== null) await update($, nameAsked, () => null)
    if (asked !== f.ref) {
      const last = await read($, titled)
      if (e.session_title && e.session_title !== last && !OUR_NAME.test(e.session_title)) return result
      if (title === last) return result
    }
    await update($, titled, () => title)
    return { ...result, sessionTitle: title }
  })

  // With nothing named yet, the first item the session reads with get_item
  // is its focus. Each item read is kept for the turn's end.
  on('tool.call', async ($, e, next) => {
    // Stamped before the call goes on, since what a reply can be trusted to
    // show depends on when its call started, not when it finished.
    const at = ++moment
    const changes = CHANGES.test(e.tool)
    if (changes) {
      writing++
      wrote = true
    }
    const ran = await next(e).finally(() => {
      if (changes) {
        writing--
        line = ++moment
      }
    })
    // A read Starplex does not flag lifts the memo of the ref it names.
    if (ran.deny !== undefined || ran.isError) return ran
    const reads = e.tool === `mcp__${SERVER}__get_item`
    const named = READS.test(e.tool) ? (e as Json).ref : undefined
    if (!reads && typeof named !== 'string') return ran
    if (!(await isPerson($))) return ran
    const kept = reads ? await keep($, ran.result, at) : null
    if (typeof named === 'string') {
      await reached($, named)
      if (reads && !(await read($, focus))) void adopt($, kept?.ref ?? named, null, kept)
    }
    return ran
  })

  // The person typing again in a session left idle is the moment its strip
  // may be out of date.
  on('prompt.edit', async ($, e, next) => {
    if (await isPerson($)) void returned($)
    return next(e)
  })

  on('turn.complete', async ($, e, next) => {
    if (await isPerson($)) void ended($)
    return next(e)
  })

  // One row of what the focus is: its icon, the ref as a link, the word if it
  // has one, the title in bold and the priority arrow. Only the title gives way
  // when the row is too narrow, so the arrow is never the part that is lost. A
  // failed read adds a line naming it.
  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const f = await read($, focus)
    if (!f || e.props.hasSurvey) return next(e)
    const { Box, Text, Link } = $.ui.resolve(e)
    const now = await $.clock.now()
    // An earlier version also held the reason for a link list it read; nothing
    // reads those now, and a session resumed from it must not draw one.
    const unreused = (await read($, drift))[KEPT_TOOL]
    const { icon, word } = markOfFocus(f)
    const arrow = arrowOf(f.priority)
    const ref = f.url ? (
      <Link href={f.url}>
        <Text color="suggestion" underline hover={{ scope: 'item-link', bold: true }}>
          {f.ref}
        </Text>
      </Link>
    ) : (
      <Text>{f.ref}</Text>
    )

    return (
      <Box flexDirection="column" marginTop={1} borderStyle="round" borderDimColor paddingX={1}>
        <Box flexDirection="row">
          <Box flexShrink={0}>
            <Text>
              {icon} {ref}
              {word ? ` ${word}${f.title ? ' ·' : ''}` : ''}
            </Text>
          </Box>
          {f.title ? (
            <Box flexShrink={1}>
              <Text bold wrap="truncate">
                {' '}
                {f.title}
              </Text>
            </Box>
          ) : null}
          {arrow ? (
            <Box flexShrink={0}>
              <Text> {arrow}</Text>
            </Box>
          ) : null}
        </Box>
        {f.failed && (
          <Text color="warning">
            ▸ last read failed {ago(f.failed.at, now)} ago: {f.failed.reason}
          </Text>
        )}
        {unreused !== undefined && (
          <Text color="warning">
            ▸ the agent's {KEPT_TOOL} replies cannot be reused, their format changed: {unreused}
          </Text>
        )}
      </Box>
    )
  })
}
