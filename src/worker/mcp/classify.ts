// Class of an operation when it depends on the arguments and the current record (R37).
export type OpClass = 'read' | 'write' | 'destructive';

const PROJECT_DESTRUCTIVE = ['retention_days', 'anonymize_ips', 'autocapture_opt_out', 'session_recording', 'heatmaps', 'replay_config', 'limits', 'error_tracking', 'public_demo'];

export function classifyOf(name: string, args: Record<string, unknown>, current: any): OpClass {
  if (name === 'projects.update') return PROJECT_DESTRUCTIVE.some(k => args[k] !== undefined) ? 'destructive' : 'write';
  if (name === 'flags.create') return args.active === false ? 'write' : 'destructive';
  if (name === 'flags.update') {
    const on = !!current?.active;
    if (args.active === true) return 'destructive';
    if (args.active === false) return on ? 'destructive' : 'write';
    return on ? 'destructive' : 'write';
  }
  if (name === 'surveys.update') {
    if (args.action) return 'destructive';
    return (current?.status ?? 'draft') === 'draft' ? 'write' : 'destructive';
  }
  if (name === 'errors.suppression_rules.update') {
    if (args.enabled === false) return 'write';
    return 'destructive';
  }
  if ((name === 'experiments.create' || name === 'experiments.update' || name === 'surveys.create') && args.action) return 'destructive';
  return 'write';
}

export function toolFor(cls: OpClass): 'call_read' | 'call_write' | 'call_destructive' {
  return cls === 'read' ? 'call_read' : cls === 'write' ? 'call_write' : 'call_destructive';
}

const SCOPE_LABEL: Record<OpClass, string> = { read: 'Read', write: 'Read and change', destructive: 'Read, change and delete' };
const SCOPE_VALUE: Record<OpClass, string> = { read: 'read', write: 'read write', destructive: 'read write destructive' };
export const scopeLabel = (cls: OpClass) => SCOPE_LABEL[cls];
export const scopeValue = (cls: OpClass) => SCOPE_VALUE[cls];
export function scopeWords(cls: OpClass) {
  return `This needs ${SCOPE_LABEL[cls]}. Disconnect the app and connect it again, choosing ${SCOPE_LABEL[cls]}.`;
}
