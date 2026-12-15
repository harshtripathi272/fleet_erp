import { useEffect, useRef } from "react";
import type { ReactNode } from "react";

/**
 * A list on the platform pages. On a phone each row stacks, with its column's name beside each value, so nothing
 * (least of all a row's buttons) hides off to the side. The names come from the table's own head.
 */
export function PlatformTable({ children }: { children: ReactNode }) {
  const table = useRef<HTMLTableElement>(null);
  useEffect(() => {
    const names = [...(table.current?.tHead?.rows[0]?.cells ?? [])].map((th) => th.textContent ?? "");
    for (const row of table.current?.tBodies[0]?.rows ?? []) [...row.cells].forEach((td, i) => { if (td.dataset.label !== names[i]) td.dataset.label = names[i] ?? ""; });
  });
  return (
    <div className="card platform-table platform-stack">
      <table className="table" ref={table}>{children}</table>
    </div>
  );
}

/** Tabs that scroll sideways on a phone: keeps the chosen one in view. */
export function useTabInView(chosen: string) {
  const nav = useRef<HTMLElement>(null);
  useEffect(() => {
    const on = nav.current?.querySelector<HTMLElement>(".is-on");
    if (!nav.current || !on || nav.current.scrollWidth <= nav.current.clientWidth) return;
    const box = nav.current.getBoundingClientRect(), tab = on.getBoundingClientRect();
    nav.current.scrollBy({ left: tab.left - box.left - (box.width - tab.width) / 2 });
  }, [chosen]);
  return nav;
}
