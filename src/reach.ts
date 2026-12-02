/**
 * Reachability tools (rs_check_reach, rs_scan_reach): resolution of tooldata / wobjdata
 * given by RAPID name into numeric frames for the add-in's /robot/reach endpoint.
 */

export interface Frame { trans: [number, number, number]; rot: [number, number, number, number] }

// Numbers of a RAPID aggregate value, in order (quoted strings removed first).
function numbers(value: string): number[] {
  const noStrings = value.replace(/"[^"]*"/g, "");
  return (noStrings.match(/[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?/g) ?? []).map(Number);
}

function booleans(value: string): boolean[] {
  return (value.replace(/"[^"]*"/g, "").match(/\b(TRUE|FALSE)\b/gi) ?? []).map(b => b.toUpperCase() === "TRUE");
}

function frame(n: number[], at: number): Frame {
  return { trans: [n[at], n[at + 1], n[at + 2]], rot: [n[at + 3], n[at + 4], n[at + 5], n[at + 6]] };
}

/** tooldata value "[TRUE,[[x,y,z],[q1,q2,q3,q4]],[mass,...]]" → tframe. Robot-held tools only. */
export function parseToolData(value: string, name: string): Frame {
  const b = booleans(value);
  const n = numbers(value);
  if (b.length < 1 || n.length < 7) throw new Error(`tooldata ${name}: cannot read value "${value}"`);
  if (!b[0]) throw new Error(`tooldata ${name}: robhold FALSE (stationary tool) is not supported`);
  return frame(n, 0);
}

/** wobjdata value "[robhold,ufprog,\"ufmec\",[[uframe]],[[oframe]]]" → frames. Fixed work objects only. */
export function parseWobjData(value: string, name: string): { uframe: Frame; oframe: Frame } {
  const b = booleans(value);
  const n = numbers(value);
  if (b.length < 2 || n.length < 14) throw new Error(`wobjdata ${name}: cannot read value "${value}"`);
  if (b[0]) throw new Error(`wobjdata ${name}: robhold TRUE (work object held by the robot) is not supported`);
  if (!b[1]) throw new Error(`wobjdata ${name}: ufprog FALSE (user frame moved by a mechanical unit) is not supported`);
  return { uframe: frame(n, 0), oframe: frame(n, 7) };
}

/** RWS path of a RAPID symbol: task-global data without module, LOCAL data needs its module. */
export function symbolPath(task: string, name: string, module?: string): string {
  return `/rw/rapid/symbol/RAPID/${encodeURIComponent(task)}/${module ? encodeURIComponent(module) + "/" : ""}${encodeURIComponent(name)}/data`;
}
