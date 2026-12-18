// Story and epic statuses as they appear in .pHive YAML are open-ended
// (pending, planning, in-progress, in_review, complete, shipped, ...). The
// dashboard groups them into four visual states and always prints the real
// word, so colour is never the only signal.
const GROUPS = {
  done: 'done',
  complete: 'done',
  completed: 'done',
  shipped: 'done',
  'in-progress': 'progress',
  in_progress: 'progress',
  'in progress': 'progress',
  in_review: 'progress',
  'in-review': 'progress',
  review: 'progress',
  planning: 'planning',
  planned: 'planning',
  pending: 'pending',
}

export function statusGroup(status) {
  return GROUPS[String(status || 'pending').toLowerCase()] || 'pending'
}

export function statusLabel(status) {
  return String(status || 'pending').replace(/_/g, ' ')
}
