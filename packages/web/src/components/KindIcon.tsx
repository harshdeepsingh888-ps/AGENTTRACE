import type { SpanKind } from "../api/types";

interface KindStyle {
  letter: string;
  badge: string;
  bar: string;
}

/** Full class names, so Tailwind sees them. */
export const KIND_STYLES: Record<SpanKind, KindStyle> = {
  agent: {
    letter: "A",
    badge: "bg-violet-100 text-violet-800 dark:bg-violet-950 dark:text-violet-200",
    bar: "bg-violet-500",
  },
  llm: {
    letter: "L",
    badge: "bg-sky-100 text-sky-800 dark:bg-sky-950 dark:text-sky-200",
    bar: "bg-sky-500",
  },
  tool: {
    letter: "T",
    badge: "bg-amber-100 text-amber-900 dark:bg-amber-950 dark:text-amber-200",
    bar: "bg-amber-500",
  },
  retrieval: {
    letter: "R",
    badge: "bg-emerald-100 text-emerald-800 dark:bg-emerald-950 dark:text-emerald-200",
    bar: "bg-emerald-500",
  },
  function: {
    letter: "F",
    badge: "bg-slate-200 text-slate-800 dark:bg-slate-800 dark:text-slate-200",
    bar: "bg-slate-500",
  },
};

export function kindStyle(kind: string): KindStyle {
  return KIND_STYLES[kind as SpanKind] ?? KIND_STYLES.function;
}

export function KindIcon({ kind }: { kind: string }) {
  const style = kindStyle(kind);
  return (
    <span
      title={kind}
      className={`inline-flex h-4 w-4 shrink-0 items-center justify-center rounded text-[10px] font-bold ${style.badge}`}
    >
      <span aria-hidden="true">{style.letter}</span>
      <span className="sr-only">{kind}</span>
    </span>
  );
}
