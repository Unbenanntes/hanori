import type {
  ImageGenerationActor,
  ImageGenerationPort,
  ImageRouteCapabilities,
} from "@cos-tool-bot/shared";
import type { Tool } from "ai";
import { describe, expect, it, vi } from "vitest";
import { createImageGenerationTools } from "./image-generation.js";

type ExecutableTool = {
  execute: (input: unknown, options: { abortSignal: AbortSignal }) => Promise<unknown>;
};

describe("create_image routing contract", () => {
  it("forwards the explicit routing intent without changing provider semantics", async () => {
    const actor: ImageGenerationActor = {
      botId: "00000000-0000-4000-8000-000000000017",
      chatId: -100,
      userId: 42,
      chatType: "supergroup",
      isBotAdmin: false,
      isDelegatedGroupAdmin: false,
    };
    const create = vi.fn().mockResolvedValue({ accepted: false, reason: "disabled" });
    const port = {
      create,
      listRoutes: vi.fn().mockResolvedValue([
        {
          ...route("general_image", true),
          backendCapabilities: [
            {
              backendId: "mcp_openai",
              presetsRequired: false,
              dynamicParameters: ["model", "size", "quality"],
              connection: { defaultModel: "vendor-image", parameterNotes: "支持 2048x1152" },
            },
          ],
        },
      ]),
      listPresets: vi.fn(),
      get: vi.fn(),
      findByDeliveryMessage: vi.fn(),
      cancel: vi.fn(),
    } as unknown as ImageGenerationPort;
    const tools = await createImageGenerationTools({ port, getActor: () => actor });

    expect(tools.create_image?.description).toContain("vendor-image");
    expect(tools.create_image?.description).toContain("支持 2048x1152");
    expect(tools.create_image?.description).toContain("预设可选");
    await (tools.create_image as Tool as unknown as ExecutableTool).execute(
      {
        purpose: "general_image",
        routingIntent: "explicit",
        prompt: "a realistic product photograph",
        presetKey: "general-default",
        parameters: { model: "vendor-image", size: "2048x1152", quality: "high" },
        seed: 7,
        materials: {
          characterIds: [12],
          personTelegramId: 42,
          assetIds: [9],
          excludedAssetIds: [10],
          skipPinned: true,
          skipDefaultOutfit: true,
          safetyMode: "safe",
        },
      },
      { abortSignal: new AbortController().signal },
    );

    expect(create).toHaveBeenCalledWith(actor, {
      purpose: "general_image",
      routingIntent: "explicit",
      prompt: "a realistic product photograph",
      materials: {
        characterIds: [12],
        personTelegramId: 42,
        assetIds: [9],
        excludedAssetIds: [10],
        skipPinned: true,
        skipDefaultOutfit: true,
        safetyMode: "safe",
      },
      presetKey: "general-default",
      parameters: { model: "vendor-image", size: "2048x1152", quality: "high" },
      seed: 7,
    });
  });

  it("returns the provider's pending approval without issuing another Telegram card", async () => {
    const result = {
      accepted: true,
      generation: {
        id: "gen",
        state: "awaiting_approval",
        approval: "required",
        providerOperationId: "op",
      },
    };
    const api = { sendMessage: vi.fn() };
    const tools = await createImageGenerationTools({
      port: {
        create: vi.fn().mockResolvedValue(result),
        listRoutes: vi.fn().mockResolvedValue([route("anime_illustration", true)]),
      } as unknown as ImageGenerationPort,
      getActor: () => routingActor,
      api: api as never,
    });
    await expect(
      (tools.create_image as unknown as ExecutableTool).execute(
        { purpose: "anime_illustration", prompt: "cat" },
        { abortSignal: new AbortController().signal },
      ),
    ).resolves.toEqual(result);
    expect(api.sendMessage).not.toHaveBeenCalled();
  });

  it("exposes the full same-chat generation context for a replied delivery", async () => {
    const actor: ImageGenerationActor = {
      botId: "00000000-0000-4000-8000-000000000017",
      chatId: -100,
      userId: 99,
      chatType: "supergroup",
      isBotAdmin: false,
      isDelegatedGroupAdmin: false,
    };
    const findByDeliveryMessage = vi.fn().mockResolvedValue({
      id: "generation-1",
      prompt: "hakurei_reimu, shrine",
      negativePrompt: "low quality",
      seed: 42,
      providerDetails: { requestBody: { samplingSteps: 28 } },
    });
    const port = {
      findByDeliveryMessage,
      listRoutes: vi.fn().mockResolvedValue([]),
    } as unknown as ImageGenerationPort;
    const tools = await createImageGenerationTools({
      port,
      getActor: () => actor,
      replyMessageId: 7389,
    });

    await expect(
      (tools.inspect_replied_image_generation as Tool as unknown as ExecutableTool).execute(
        {},
        { abortSignal: new AbortController().signal },
      ),
    ).resolves.toMatchObject({
      found: true,
      generation: { prompt: "hakurei_reimu, shrine", seed: 42 },
    });
    expect(findByDeliveryMessage).toHaveBeenCalledWith(actor, 7389);
  });
});

function route(
  purpose: ImageRouteCapabilities["purpose"],
  enabled: boolean,
): ImageRouteCapabilities {
  return {
    purpose,
    enabled,
    provider: purpose === "general_image" ? "general_backend" : "mcp_pixai",
    label: purpose,
    useWhen: "Generate an image",
    avoidWhen: "",
    examples: [],
    presets: [],
  };
}

const routingActor: ImageGenerationActor = {
  botId: "00000000-0000-4000-8000-000000000017",
  chatId: -100,
  userId: 42,
  chatType: "supergroup",
  isBotAdmin: false,
  isDelegatedGroupAdmin: false,
};

async function purposeChoices(tool: Tool) {
  const schema = tool.inputSchema as {
    jsonSchema: { properties: { purpose: { enum: string[] } } };
  };
  return (await schema.jsonSchema).properties.purpose.enum;
}

describe("available image routes", () => {
  it("excludes disabled general images from both creation and preset selection", async () => {
    const listRoutes = vi
      .fn()
      .mockResolvedValue([route("anime_illustration", true), route("general_image", false)]);
    const port = { listRoutes } as unknown as ImageGenerationPort;
    const tools = await createImageGenerationTools({ port, getActor: () => routingActor });

    expect(await purposeChoices(tools.create_image!)).toEqual(["anime_illustration"]);
    expect(await purposeChoices(tools.list_image_presets!)).toEqual(["anime_illustration"]);
    expect(listRoutes).toHaveBeenCalledWith(routingActor, { includePresets: false });
  });

  it("refreshes the allowed choices when configuration changes between turns", async () => {
    const listRoutes = vi
      .fn()
      .mockResolvedValueOnce([route("anime_illustration", true), route("general_image", true)])
      .mockResolvedValueOnce([route("anime_illustration", true), route("general_image", false)]);
    const port = { listRoutes } as unknown as ImageGenerationPort;
    const first = await createImageGenerationTools({ port, getActor: () => routingActor });
    const second = await createImageGenerationTools({ port, getActor: () => routingActor });

    expect(await purposeChoices(first.create_image!)).toEqual([
      "anime_illustration",
      "general_image",
    ]);
    expect(await purposeChoices(second.create_image!)).toEqual(["anime_illustration"]);
  });

  it("supports a general-only configuration without exposing the disabled anime route", async () => {
    const port = {
      listRoutes: vi
        .fn()
        .mockResolvedValue([route("anime_illustration", false), route("general_image", true)]),
    } as unknown as ImageGenerationPort;
    const tools = await createImageGenerationTools({ port, getActor: () => routingActor });
    expect(await purposeChoices(tools.create_image!)).toEqual(["general_image"]);
  });

  it("keeps task management but hides creation and presets when no routes are available", async () => {
    const port = {
      listRoutes: vi
        .fn()
        .mockResolvedValue([route("anime_illustration", false), route("general_image", false)]),
    } as unknown as ImageGenerationPort;
    const tools = await createImageGenerationTools({
      port,
      getActor: () => routingActor,
      replyMessageId: 12,
    });

    expect(tools.create_image).toBeUndefined();
    expect(tools.list_image_presets).toBeUndefined();
    expect(tools.get_image_generation).toBeDefined();
    expect(tools.cancel_image_generation).toBeDefined();
    expect(tools.inspect_replied_image_generation).toBeDefined();
  });

  it("advertises configured defaultPresetKey and forwards resolutionKey", async () => {
    const create = vi.fn().mockResolvedValue({ accepted: false, reason: "disabled" });
    const port = {
      create,
      listRoutes: vi.fn().mockResolvedValue([
        {
          ...route("anime_illustration", true),
          defaultPresetKey: "tsubaki-35-pro",
          defaultPresets: { mcp_pixai: "tsubaki-35-pro" },
        },
      ]),
      listPresets: vi.fn(),
    } as unknown as ImageGenerationPort;
    const tools = await createImageGenerationTools({ port, getActor: () => routingActor });

    expect(tools.create_image?.description).toContain("默认预设 mcp_pixai=tsubaki-35-pro");
    expect(tools.create_image?.description).toContain("优先使用管理员配置的默认预设");

    await (tools.create_image as unknown as ExecutableTool).execute(
      {
        purpose: "anime_illustration",
        routingIntent: "semantic",
        prompt: "wide sunset landscape",
        resolutionKey: "landscape-xl",
      },
      { abortSignal: new AbortController().signal },
    );

    expect(create).toHaveBeenCalledWith(routingActor, {
      purpose: "anime_illustration",
      routingIntent: "semantic",
      prompt: "wide sunset landscape",
      resolutionKey: "landscape-xl",
    });
  });

  it("exposes PixAI task inspection and preset saving only to bot admins, while exposing LoRA search to members", async () => {
    const inspectPixaiTask = vi.fn().mockResolvedValue({ ok: true, task: { id: "2094" } });
    const savePresetFromTask = vi.fn().mockResolvedValue({ ok: true, preset: { key: "soft-ink" } });
    const searchPixaiLoras = vi.fn().mockResolvedValue({ ok: true, items: [] });
    const port = {
      listRoutes: vi.fn().mockResolvedValue([route("anime_illustration", true)]),
      inspectPixaiTask,
      savePresetFromTask,
      searchPixaiLoras,
    } as unknown as ImageGenerationPort;

    const memberTools = await createImageGenerationTools({ port, getActor: () => routingActor });
    expect(memberTools.inspect_pixai_task).toBeUndefined();
    expect(memberTools.save_image_preset_from_task).toBeUndefined();
    expect(memberTools.search_pixai_loras).toBeDefined();

    const adminActor: ImageGenerationActor = { ...routingActor, isBotAdmin: true };
    const adminTools = await createImageGenerationTools({ port, getActor: () => adminActor });
    expect(adminTools.inspect_pixai_task).toBeDefined();
    expect(adminTools.save_image_preset_from_task).toBeDefined();
    expect(adminTools.search_pixai_loras).toBeDefined();

    await expect(
      (adminTools.inspect_pixai_task as unknown as ExecutableTool).execute(
        { taskId: "2094287541476171700" },
        { abortSignal: new AbortController().signal },
      ),
    ).resolves.toEqual({ ok: true, task: { id: "2094" } });
    expect(inspectPixaiTask).toHaveBeenCalledWith(adminActor, "2094287541476171700");

    const saveSchema = adminTools.save_image_preset_from_task!.inputSchema as unknown as {
      validate: (value: unknown) => Promise<{ success: boolean; value?: Record<string, unknown> }>;
    };
    const invalid = await saveSchema.validate({ key: "soft-ink", name: "Soft Ink" });
    expect(invalid.success).toBe(false);
    const parsed = await saveSchema.validate({
      taskId: "2094287541476171700",
      key: "soft-ink",
      name: "Soft Ink",
    });
    expect(parsed.success).toBe(true);
    expect(parsed.value).toMatchObject({
      taskId: "2094287541476171700",
      key: "soft-ink",
      name: "Soft Ink",
      autoApprove: true,
      maxUsesPer24Hours: 50,
      expiresInDays: 90,
    });

    await (adminTools.save_image_preset_from_task as unknown as ExecutableTool).execute(
      parsed.value,
      { abortSignal: new AbortController().signal },
    );
    expect(savePresetFromTask).toHaveBeenCalledWith(adminActor, {
      taskId: "2094287541476171700",
      key: "soft-ink",
      name: "Soft Ink",
      autoApprove: true,
      maxUsesPer24Hours: 50,
      expiresInDays: 90,
    });

    await (adminTools.search_pixai_loras as unknown as ExecutableTool).execute(
      { keyword: "watercolor", baseModelVersionId: "2084181602237314823", size: 5 },
      { abortSignal: new AbortController().signal },
    );
    expect(searchPixaiLoras).toHaveBeenCalledWith(adminActor, {
      keyword: "watercolor",
      baseModelVersionId: "2084181602237314823",
      size: 5,
    });
  });
});
