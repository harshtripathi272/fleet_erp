import { useQuery } from "@tanstack/react-query";
import { api } from "../api/client";
import type { ShortageRule } from "../domain/calc";

/** The company's shortage policies, for showing a shortage before it is recorded. Someone who may not read them gets none. */
export function useShortageRules(on = true): ShortageRule[] {
  const { data } = useQuery({ queryKey: ["shortage-policies"], enabled: on, staleTime: 60_000, queryFn: () => api<ShortageRule[]>("/shortage-policies", { query: { status: "active", limit: 100 } }).catch(() => []) });
  return data ?? [];
}
