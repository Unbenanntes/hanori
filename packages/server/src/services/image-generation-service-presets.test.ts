import type { Database } from "@cos-tool-bot/database";
import type { ImageGovernanceConfig } from "@cos-tool-bot/shared";
import { describe, expect, it, vi } from "vitest";
import {
  DEFAULT_IMAGE_GOVERNANCE_CONFIG,
  ImageGenerationService,
} from "./image-generation-service.js";
import {
  ACTOR,
  createDependencies,
  generationRow,
  query,
} from "./image-generation-service-test-fakes.js";

function fixture(options?: {
  allowedPresetKeys?: string[];
  useBackends?: boolean;
  rows?: Record<string, unknown>[];
}) {
  const deps = createDependencies();
  const config: ImageGovernanceConfig = structuredClone(DEFAULT_IMAGE_GOVERNANCE_CONFIG);
  const allowed = options?.allowedPresetKeys ?? [];
  config.routes[0]!.allowedPresetKeys = [...allowed];
  if (options?.useBackends) {
    config.routes[0]!.backends = [
      {
        backendId: "mcp_pixai",
        enabled: true,
        defaultPresetKey: allowed[0],
        allowedPresetKeys: [...allowed],
      },
    ];
  }

  let savedConfig: ImageGovernanceConfig | undefined;
  const rows = options?.rows ?? [];
  const pixai = {
    ...deps.pixai,
    inspectPixaiTask: vi.fn().mockResolvedValue({
      task: { id: "2094287541476171700" },
      loras: [{ id: "lora-1", weight: 0.8 }],
      prompt: "anime sunset",
    }),
    createPresetFromTask: vi.fn().mockResolvedValue({
      preset: { key: "watercolor-style", name: "Watercolor Style" },
      extracted: { modelVersionId: "2084181602237314823" },
    }),
    searchPixaiLoras: vi.fn().mockResolvedValue({
      items: [{ id: "lora-1", name: "Watercolor LoRA" }],
    }),
  };

  const onConflictDoUpdate = vi.fn(async (arg: { set: { config: ImageGovernanceConfig } }) => {
    savedConfig = arg.set.config;
  });
  const db = {
    select: vi.fn((projection?: Record<string, unknown>) =>
      projection && "config" in projection ? query([{ config }]) : query(rows),
    ),
    insert: vi.fn(() => ({
      values: vi.fn(() => ({
        onConflictDoUpdate,
      })),
    })),
  } as unknown as Database;

  const service = new ImageGenerationService({
    db,
    pixai: pixai as never,
    artifacts: deps.artifacts as never,
    usageGovernor: deps.usageGovernor as never,
    logger: deps.logger as never,
  });

  return {
    service,
    pixai,
    config,
    getSavedConfig: () => savedConfig,
    onConflictDoUpdate,
  };
}

describe("ImageGenerationService PixAI task inspection & preset saving", () => {
  it("enforces bot admin role for inspect and preset creation, while allowing eligible members to search LoRAs", async () => {
    const { service, pixai } = fixture();
    const member = { ...ACTOR, isBotAdmin: false, isDelegatedGroupAdmin: true };

    await expect(service.inspectPixaiTask(member, "2094")).resolves.toEqual({
      ok: false,
      error: "Only bot admins can inspect PixAI tasks or save presets",
    });
    await expect(
      service.savePresetFromTask(member, { taskId: "2094", key: "style", name: "Style" }),
    ).resolves.toEqual({
      ok: false,
      error: "Only bot admins can inspect PixAI tasks or save presets",
    });
    await expect(service.searchPixaiLoras(member, { keyword: "ink" })).resolves.toEqual({
      ok: true,
      items: [{ id: "lora-1", name: "Watercolor LoRA" }],
    });

    expect(pixai.inspectPixaiTask).not.toHaveBeenCalled();
    expect(pixai.createPresetFromTask).not.toHaveBeenCalled();
    expect(pixai.searchPixaiLoras).toHaveBeenCalledWith({ keyword: "ink" });
  });

  it("blocks LoRA search when image generation is disabled for the chat", async () => {
    const { service, pixai } = fixture();
    const member = { ...ACTOR, isBotAdmin: false, isDelegatedGroupAdmin: false };

    await expect(service.searchPixaiLoras(member, { keyword: "ink" })).resolves.toEqual({
      ok: false,
      error: "Image generation is not enabled for this chat",
    });
    expect(pixai.searchPixaiLoras).not.toHaveBeenCalled();
  });

  it("inspects a PixAI task and searches LoRAs for bot admins", async () => {
    const { service, pixai } = fixture();

    await expect(service.inspectPixaiTask(ACTOR, " 2094287541476171700 ")).resolves.toEqual({
      ok: true,
      task: { id: "2094287541476171700" },
      loras: [{ id: "lora-1", weight: 0.8 }],
      prompt: "anime sunset",
    });
    expect(pixai.inspectPixaiTask).toHaveBeenCalledWith("2094287541476171700");

    await expect(
      service.searchPixaiLoras(ACTOR, { keyword: " watercolor ", size: 5 }),
    ).resolves.toEqual({
      ok: true,
      items: [{ id: "lora-1", name: "Watercolor LoRA" }],
    });
    expect(pixai.searchPixaiLoras).toHaveBeenCalledWith({ keyword: "watercolor", size: 5 });
  });

  it("creates a preset from taskId and appends its key when allowedPresetKeys is non-empty", async () => {
    const { service, pixai, getSavedConfig } = fixture({
      allowedPresetKeys: ["tsubaki-default"],
      useBackends: true,
    });

    const result = await service.savePresetFromTask(ACTOR, {
      taskId: "2094287541476171700",
      key: "watercolor-style",
      name: "Watercolor Style",
      description: "Soft watercolor look",
      autoApprove: true,
      maxUsesPer24Hours: 50,
      expiresInDays: 90,
    });

    expect(pixai.createPresetFromTask).toHaveBeenCalledWith({
      taskId: "2094287541476171700",
      key: "watercolor-style",
      name: "Watercolor Style",
      description: "Soft watercolor look",
      autoApprove: true,
      maxUsesPer24Hours: 50,
      expiresInDays: 90,
    });
    expect(result).toMatchObject({
      ok: true,
      preset: { key: "watercolor-style", name: "Watercolor Style" },
      governanceUpdated: true,
      addedToAllowedPresetKeys: "watercolor-style",
    });
    const saved = getSavedConfig();
    expect(saved?.routes[0]?.allowedPresetKeys).toEqual(["tsubaki-default", "watercolor-style"]);
    expect(saved?.routes[0]?.backends?.[0]?.allowedPresetKeys).toEqual([
      "tsubaki-default",
      "watercolor-style",
    ]);
  });

  it("does not mutate governance config when allowedPresetKeys is empty", async () => {
    const { service, onConflictDoUpdate } = fixture({ allowedPresetKeys: [] });

    const result = await service.savePresetFromTask(ACTOR, {
      taskId: "2094287541476171700",
      key: "watercolor-style",
      name: "Watercolor Style",
    });

    expect(result).toMatchObject({ ok: true, governanceUpdated: false });
    expect(onConflictDoUpdate).not.toHaveBeenCalled();
  });

  it("resolves generationId to operationId for PixAI generations and rejects non-PixAI tasks", async () => {
    const pixaiRow = generationRow({
      id: "gen-pixai-1",
      provider: "mcp_pixai",
      providerOperationId: "op-pixai-99",
    });
    const { service, pixai } = fixture({ rows: [pixaiRow] });

    await expect(
      service.savePresetFromTask(ACTOR, {
        generationId: "gen-pixai-1",
        key: "watercolor-style",
        name: "Watercolor Style",
      }),
    ).resolves.toMatchObject({ ok: true, preset: { key: "watercolor-style" } });

    expect(pixai.createPresetFromTask).toHaveBeenCalledWith({
      operationId: "op-pixai-99",
      key: "watercolor-style",
      name: "Watercolor Style",
    });

    const openaiRow = generationRow({
      id: "gen-openai-1",
      provider: "mcp_openai",
      providerOperationId: "op-openai-1",
    });
    const nonPixai = fixture({ rows: [openaiRow] });
    await expect(
      nonPixai.service.savePresetFromTask(ACTOR, {
        generationId: "gen-openai-1",
        key: "watercolor-style",
        name: "Watercolor Style",
      }),
    ).resolves.toEqual({
      ok: false,
      error: "Generation task is not a PixAI MCP operation",
    });
    expect(nonPixai.pixai.createPresetFromTask).not.toHaveBeenCalled();
  });
});
