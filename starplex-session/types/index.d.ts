export type Focus = {
  ref: string
  // The priority label's value; null when the item holds none.
  priority: string | null
  title: string
  // The icon before the ref, and the word after it if the item needs one. Absent
  // on a focus stored by the version before them, which held the two fields below.
  icon?: string
  word?: string | null
  // What the earlier version's name called the item, such as "Focused goal", and
  // whether it was a goal. Read only where there is no icon.
  kind?: string
  isGoal?: boolean
  url: string | null
  // The organization the focus's last read named, whose replies alone are reused for
  // it. Absent on a focus stored before it was kept.
  organization?: string
  // The newest read that failed, what it said and when. The strip keeps the
  // last contents it read and names this; null once a refresh has read cleanly.
  failed: { reason: string; at: string } | null
}

declare module 'claude-code' {
  interface PluginState {
    'starplex-session': {
      focus: Focus | null
      pinned: boolean
      titled: string | null
      nameAsked: string | null
      toasted: string[]
      drift: Record<string, string>
      drifted: boolean
    }
  }
}
