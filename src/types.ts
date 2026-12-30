export type Kind = 'function' | 'method' | 'class' | 'type' | 'value' | 'test' | 'file';

/** Something that can change or break. The `file` kind stands for the code that runs when a file is loaded. */
export interface Node { id: string; file: string; name: string; kind: Kind; start: number; end: number; /** Its own code, without comments, layout or anything nested that has a node of its own. */ hash: string }

/** `from` uses `to`. An edge is not sure when it rests on a matching name or a possible override. */
export interface Edge { from: string; to: string; line: number; sure: boolean }

/** Text in the code that looks like the path of a code file, a web page or a folder with one in it. */
export interface Mention { from: string; text: string; line: number }

export interface Facts { nodes: Node[]; edges: Edge[]; warnings: string[]; mentions?: Mention[]; /** What each JavaScript or TypeScript file exports as its default, by file. */ defaults?: Record<string, string> }

export interface Hit {
  id: string;
  /** How many uses away from the nearest change. 0 is the change itself. */
  distance: number;
  /** The next step back towards the change, and the line where it is used. */
  via: string | null;
  line: number;
  /** True when a chain of sure edges leads here. */
  sure: boolean;
}

export type ChangeKind = 'edited' | 'added' | 'removed';
export interface Change { id: string; kind: ChangeKind; node: Node }

export interface Report {
  title: string;
  changes: Change[];
  hits: Hit[];
  /** Every node named above, by id. */
  nodes: Record<string, Node>;
  tests: string[];
  totalTests: number;
  /** Changed code that no test reaches. */
  unwatched: string[];
  commands: string[];
  /** Changed files that cannot be traced, such as settings and styles. */
  untraced: string[];
  /** The ones among them that are code but could not be read, for a mistake in them or a missing language. Nobody can say whether a test reaches them. */
  unread: string[];
  warnings: string[];
}

/** How often and how recently one piece of code changed, read from Git. Times are seconds since 1970. */
export interface Churn {
  /** Commits that touched its own lines, the one that wrote it included. */
  changes: number;
  /** The ones inside the recent window. */
  recent: number;
  /** Every change counts 1 on the day it lands and half as much for every 90 days since. */
  weighted: number;
  last: number | null;
  /** When it was written, if that is inside the history that was read. */
  born: number | null;
}

export interface History {
  /** False when there is no Git history to read. Churn is then left out of the score. */
  available: boolean;
  commits: number;
  /** A shallow clone hides older changes, so churn is undercounted. */
  shallow: boolean;
  /** The oldest commit that was read. */
  since: number | null;
  note: string;
}

export interface FaultLine {
  id: string;
  node: Node;
  /** Place in the whole project, from 1. */
  rank: number;
  /** 0 to 100: (60% reach + 40% churn) × exposure. Just reach × exposure when there is no history. */
  score: number;
  /** Other code that depends on it, the tests that would notice, and the share of the score's scale that earns. */
  reach: { places: number; tests: number; value: number };
  /** Steps to the nearest test, or null when none reaches it. Exposure is 0.25 when a test uses it directly, 0.15 more for each further step up to 0.7, and 1 with no test. */
  cover: { nearest: number | null; sure: boolean; exposure: number };
  churn: Churn & { value: number };
  /** The entry in one sentence. */
  why: string;
}

export interface FaultLines {
  name: string;
  formula: string;
  /** The window that "recent" means, in days. */
  days: number;
  history: History;
  /** How many pieces of code were ranked, before any filter or limit. */
  total: number;
  /** How many match the filter, before the limit. */
  matched: number;
  lines: FaultLine[];
  warnings: string[];
}
