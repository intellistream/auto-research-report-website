import Ajv2020 from "ajv/dist/2020.js";
import schema from "../../server/schemas/ResearchContracts.v1.schema.json";
import { AgentHttpClient, agentPathId } from "./workbench-agent-api";
import { AgentApiError } from "./workbench-agent-contracts";
import type { CreateMaterialManifest, MaterialManifestView } from "./workbench-research-contracts";

const validate = new Ajv2020({ strict: false, coerceTypes: false }).compile<MaterialManifestView>({
  ...schema, $ref: "#/$defs/MaterialManifestView",
});

export function isManifestRebuildError(error: unknown): error is AgentApiError {
  return error instanceof AgentApiError && error.status === 409;
}

export class WorkbenchMaterialManifestApi extends AgentHttpClient {
  private parse(value: unknown, scope: { id?: string; projectId?: string; sessionId?: string }): MaterialManifestView {
    if (!validate(value) || Object.entries(scope).some(([key, expected]) => value[key as keyof MaterialManifestView] !== expected)) {
      throw new Error("Invalid material manifest");
    }
    const manifest = value.manifest;
    if ((value.state === "revoked") !== (manifest === null)
      || (manifest && (manifest.id !== value.id || manifest.projectId !== value.projectId
        || manifest.sessionId !== value.sessionId || manifest.revision !== value.revision))
      || value.canConfirm !== (value.state === "draft" && manifest !== null)) throw new Error("Invalid manifest scope");
    return value;
  }

  create(sessionId: string, input: CreateMaterialManifest, signal?: AbortSignal): Promise<MaterialManifestView> {
    return this.request(`/api/agent/sessions/${agentPathId(sessionId)}/material-manifests`, {
      method: "POST", body: input, signal,
      parse: value => this.parse(value, { sessionId, projectId: input.projectId }),
    });
  }

  get(id: string, signal?: AbortSignal): Promise<MaterialManifestView> {
    return this.request(`/api/agent/material-manifests/${agentPathId(id)}`, {
      signal, parse: value => this.parse(value, { id }),
    });
  }
}
