export type Kind = 'function' | 'method' | 'class' | 'type' | 'value' | 'test' | 'file';

/** Something that can change or break. The `file` kind stands for the code that runs when a file is loaded. */
export interface Node { id: string; file: string; name: string; kind: Kind; start: number; end: number; /** Its own code, without comments, layout or anything nested that has a node of its own. */ hash: string }

/** `from` uses `to`. An edge is not sure when it rests on a matching name or a possible override. */
export interface Edge { from: string; to: string; line: number; sure: boolean }

/** Text in the code that looks like the path of a code file. */
export interface Mention { from: string; text: string; line: number }

export interface Facts { nodes: Node[]; edges: Edge[]; warnings: string[]; mentions?: Mention[] }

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
  warnings: string[];
}
