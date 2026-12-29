// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import corpus from "../../server/tests/fixtures/judgment_locator_integration.json";
import { WorkbenchFalsifiableCard } from "./WorkbenchFalsifiableCard";
import { WorkbenchProjectJudgmentsApi, judgmentSubmissionErrors } from "./workbench-project-judgments-api";
import { AgentApiError } from "./workbench-agent-contracts";
import type { FalsifiableJudgmentCard, ProjectEvidenceItem, WriteJudgment } from "./workbench-research-contracts";

afterEach(cleanup);
it.each(corpus.cases)("maps the production gate's $name 422 to the submitted evidence identity", async test => {
  const card = { ...corpus.card, epistemicStatus: test.status, supportingEvidenceIds: test.supportingEvidenceIds, counterEvidenceIds: test.counterEvidenceIds } as FalsifiableJudgmentCard;
  const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify({ detail: { code: "judgment_validation", errors: test.errors } }),
    { status: 422, headers: { "Content-Type": "application/json" } }));
  const api = new WorkbenchProjectJudgmentsApi({ getCsrfToken: () => "csrf", currentAuthEpoch: () => 1 }, { fetchImpl });
  // The source lost its locator after the editor's authorized read. The server
  // fixture exercises current data; this view deliberately still holds the old locator.
  const pins = [{ ...corpus.missing, locator: corpus.located.locator }, corpus.located] as ProjectEvidenceItem[];
  const save = vi.fn((input: WriteJudgment, revision: number) => api.revise(card.projectId, card.id, revision, input));
  render(<WorkbenchFalsifiableCard card={card} evidence={pins} onSave={save} onDelete={vi.fn()} />);
  fireEvent.click(screen.getByRole("button", { name: "修订" }));
  const claim = screen.getByLabelText("判断内容") as HTMLTextAreaElement;
  fireEvent.change(claim, { target: { value: "retain the rejected revision draft" } });
  fireEvent.click(screen.getByRole("button", { name: "提交判断" }));
  await waitFor(() => expect(screen.getAllByRole("alert")).toHaveLength(1));
  const missing = screen.getByText(/Missing locator v3 · v3/).closest(".wb-judgment-evidence") as HTMLElement;
  expect(within(missing).getByRole("alert").textContent).toBe(test.errors[0].message);
  expect(claim.value).toBe("retain the rejected revision draft");
  expect(save).toHaveBeenCalledOnce();
  const sent = JSON.parse(String(fetchImpl.mock.calls[0][1]?.body));
  expect(sent.expectedRevision).toBe(card.revision);
  expect(sent.supportingEvidenceIds).toEqual(test.supportingEvidenceIds);
  expect(sent.counterEvidenceIds).toEqual(test.counterEvidenceIds);
  fireEvent.change(screen.getByRole("combobox", { name: /证据关系 · Located v2/ }), { target: { value: "" } });
  expect(within(missing).getByRole("alert").textContent).toBe(test.errors[0].message);
  fireEvent.change(screen.getByRole("combobox", { name: /证据关系 · Missing locator v3/ }), { target: { value: "" } });
  expect(within(missing).queryByRole("alert")).toBeNull();
});
it("keeps unresolvable response indexes visible at group level and leaves note errors intact", () => {
  const error = new AgentApiError("Invalid", "judgment_validation", 422, { details: { errors: [
    { field: "counterEvidenceIds.9", code: "counter_locator_required", message: "Unknown submitted row" },
    { field: "expectedNoteVersion", code: "required", message: "Check note version" },
  ] } });
  expect(judgmentSubmissionErrors(error, { counterEvidenceIds: ["one"] } as WriteJudgment)).toEqual({
    counterEvidenceIds: "Unknown submitted row", expectedNoteVersion: "Check note version",
  });
});
