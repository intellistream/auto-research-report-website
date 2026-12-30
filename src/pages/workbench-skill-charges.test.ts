import { expect, it } from "vitest";
import { budgetText, chargeTotal, parseCharges } from "./workbench-skill-charges";

it("keeps exact per-attempt amounts, unreconciled attempts and balance separate", () => {
  const first = {stage:"reading",attempt:1,status:"settled",amountNusd:"10000000000000001"};
  const receipt = {runId:"r1",revision:3,attempts:[first,{...first,attempt:2,amountNusd:"999999999"}],
    budget:{estimateNusd:"30000000",remainingNusd:"800000000"}};
  expect(chargeTotal(parseCharges(receipt,"r1"))).toBe("已扣 10000001 USD");
  expect(budgetText(receipt.budget)).toContain("0.03 USD");
  expect(budgetText(receipt.budget)).toContain("0.8 USD");
  expect(chargeTotal(parseCharges({...receipt,attempts:[first,{...first,attempt:2,status:"pending",amountNusd:null}]},"r1"))).toBe("费用待核对");
  expect(() => parseCharges({...receipt,attempts:[first,first]},"r1")).toThrow();
  expect(() => parseCharges(receipt,"r2")).toThrow();
  expect(() => parseCharges({...receipt,attempts:[{...first,amountNusd:"NaN"}]},"r1")).toThrow();
});
