import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { CostAmount, isIncludedUsage } from "./CostAmount";

describe("subscription usage amounts", () => {
  it("requires a complete, exclusively included breakdown", () => {
    const rows = [{ billingType: "subscription_included", eventCount: 2 }];
    expect(isIncludedUsage(rows, 2)).toBe(true);
    expect(isIncludedUsage(rows, 3)).toBe(false);
    expect(isIncludedUsage([], 0)).toBe(false);
    expect(isIncludedUsage([...rows, { billingType: "metered_api", eventCount: 1 }], 3)).toBe(false);
  });

  it("separates included usage, zero metered cost, actual charges, and missing prices", () => {
    const included = renderToStaticMarkup(<CostAmount included costCents={0} suffix="(0%)" />);
    expect(included).toContain("Included in subscription");
    expect(included).not.toContain("(0%)");
    expect(renderToStaticMarkup(<CostAmount costCents={0} />)).toContain("$0.00");
    expect(renderToStaticMarkup(<CostAmount included costCents={125} />)).toContain("$1.25");
    expect(renderToStaticMarkup(<CostAmount costCents={0} eventCount={1} unpricedEventCount={1} />)).toContain("—");
  });
});
