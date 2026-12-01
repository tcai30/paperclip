import type { ReactNode } from "react";
import type { CostByAgent } from "@paperclipai/shared";
import { formatCents } from "../lib/utils";
import { CostEstimateLabel } from "./CostEstimateLabel";
import { Badge } from "./ui/badge";

/** Only classify complete groups; a partial breakdown can omit metered charges. */
export function isIncludedUsage(
  rows: ReadonlyArray<{ billingType: string; eventCount?: number }>,
  eventCount: number | undefined,
) {
  return !!eventCount && rows.length > 0
    && rows.every(row => row.billingType === "subscription_included")
    && rows.reduce((count, row) => count + (row.eventCount ?? 0), 0) === eventCount;
}

export function CostAmount({
  costCents,
  eventCount,
  estimatedEventCount,
  unpricedEventCount,
  included = false,
  showUnavailableCount = false,
  suffix,
}: Pick<CostByAgent, "costCents"> & Partial<Pick<CostByAgent, "eventCount" | "estimatedEventCount">> & {
  included?: boolean;
  unpricedEventCount?: number;
  showUnavailableCount?: boolean;
  suffix?: ReactNode;
}) {
  const covered = included && costCents === 0;
  const entirelyUnpriced = costCents === 0 && (eventCount ?? 0) > 0 && unpricedEventCount === eventCount;
  return (
    <div className="flex flex-col items-end gap-1 text-right">
      <div className="whitespace-nowrap font-mono font-medium tabular-nums">
        {covered ? "Included in subscription" : entirelyUnpriced ? "—" : formatCents(costCents)}
        {!covered && suffix}
      </div>
      <CostEstimateLabel eventCount={eventCount} estimatedEventCount={estimatedEventCount} />
      {showUnavailableCount && !!unpricedEventCount && <Badge variant="outline" className="font-normal text-muted-foreground">
        {unpricedEventCount} {unpricedEventCount === 1 ? "cost" : "costs"} unavailable
      </Badge>}
    </div>
  );
}
