import { IMAGE_DYNAMIC_PARAMETER_PATTERNS } from "@cos-tool-bot/shared";
import type {
  GenerationMaterialSelection,
  ImageGenerationActor,
  ImageGenerationPort,
  ImagePurpose,
  ImageProviderRoute,
} from "@cos-tool-bot/shared";
import type { Tool } from "ai";
import { tool } from "ai";
import type { Api } from "grammy";
import { z } from "zod";
import { zodToAiSchema } from "./utils.js";
import {
  awaitsImageConfirmation,
  sendImageConfirmationMessage,
} from "../handlers/image-confirmation.js";

const imageDynamicParametersSchema = z
  .object({
    model: z.string().trim().min(1).max(100).optional(),
    size: z.string().regex(IMAGE_DYNAMIC_PARAMETER_PATTERNS.size).optional(),
    quality: z.enum(["auto", "low", "medium", "high"]).optional(),
    aspectRatio: z.string().regex(IMAGE_DYNAMIC_PARAMETER_PATTERNS.aspectRatio).optional(),
    imageSize: z.string().regex(IMAGE_DYNAMIC_PARAMETER_PATTERNS.imageSize).optional(),
  })
  .strict();

export interface ImageGenerationToolOptions {
  port: ImageGenerationPort;
  getActor: () => ImageGenerationActor;
  description?: string;
  replyMessageId?: number;
  api?: Api;
}

export async function createImageGenerationTools({
  port,
  getActor,
  description,
  replyMessageId,
  api,
}: ImageGenerationToolOptions): Promise<Record<string, Tool>> {
  const tools: Record<string, Tool> = {
    get_image_generation: tool({
      description:
        "查询当前用户有权查看的图片任务。分别报告生成状态、deliveryState 和取消结果；只有 delivered 且有 Telegram message IDs 才表示已交付，unknown 不可自动重发。",
      inputSchema: zodToAiSchema(
        z.object({ generationId: z.string().min(1).max(128).describe("图片生成任务 id") }),
      ),
      execute: async ({ generationId }) => {
        const generation = await port.get(getActor(), generationId);
        return generation ? { found: true, generation } : { found: false };
      },
    }),
    cancel_image_generation: tool({
      description:
        "请求取消当前用户有权操作的图片生成。供应商接受取消请求不等于已经取消，只有状态变为 cancelled 才表示确认取消。",
      inputSchema: zodToAiSchema(
        z.object({ generationId: z.string().min(1).max(128).describe("图片生成任务 id") }),
      ),
      execute: async ({ generationId }) => port.cancel(getActor(), generationId),
    }),
  };

  if (port.retryDelivery) {
    tools.retry_image_delivery = tool({
      description:
        "仅在已生成且确定未发送（deliveryState=failed）时重试原图片投递；不重新生图。unknown、正在投递及已交付任务禁止重发。",
      inputSchema: zodToAiSchema(z.object({ generationId: z.string().min(1).max(128) })),
      execute: async ({ generationId }) => port.retryDelivery!(getActor(), generationId),
    });
  }

  const routes = (await port.listRoutes(getActor(), { includePresets: false })).filter(
    (route) => route.enabled,
  );
  const purposes = routes.map((route) => route.purpose);
  if (purposes.length > 0) {
    const purposeSchema = z.enum(purposes).describe("只能选择当前已启用的图片用途；以此枚举为准。");
    Object.assign(tools, {
      create_image: tool({
        description: [
          description ?? "创建一项异步图片生成，Bot 会在后台恢复并投递结果。",
          "加载 Skill、列预设和准备提示词不等于提交。accepted 仅表示本地已接收请求；排队、待审批和生成中都不能声称已交付。只有真实 Telegram 回执才表示已交付。",
          "只能从当前可用路由中选择；未列出的路由不可用。不要在失败后自动切换供应商。",
          "只有 anime_illustration 可用时，生图请求使用该路由；不要因照片或写实风格选择未启用的后端。",
          "用户要求画指定虚构角色或作品角色时，不得自动绑定请求者本人或其默认代表形象。personTelegramId 仅在本次明确要求本人/某位群友时填写；“帮我画”“给我画”只表示请求者，不表示画本人。",
          "用户明确指定已保存角色、群友形象或提示词资产时，通过 materials 传递已检索确认的 id；不要把群友身份或 NSFW 模式当作模型可自行推断的默认值。",
          "服务端会重新校验 Bot 隔离、角色可见性、安全设置和 pinned 注入；明确选择的素材优先，冲突的 pinned 资产应通过 excludedAssetIds 排除。",
          "预设选择规则：若用户未明确要求切换模型、低成本试画风（如 Flash）或指定其他预设，必须优先使用管理员配置的默认预设（可直接省略 presetKey），不要沿用聊天历史里的旧预设。需要查看各预设能做什么、切换试画风或按场景选画幅（resolutionKey）时，先调用 list_image_presets。",
          "临时叠加 LoRA：用户发来 PixAI LoRA 链接（https://pixai.art/model/...）、版本 ID 或要求挂某个画风/角色 LoRA 时，直接通过 loras 参数传入（可先用 resolve_pixai_model / search_pixai_loras 查询名称与默认触发词，并把触发词写入 prompt 或 triggerWords）；会叠加在当前预设上并保持自动审批。",
          'Prompt Helper（PH）控制：若用户表达了「关 ph / 关闭 prompt helper / 不要扩写 / 原样直出提示词 / 严格按我的 tag 画」等意图，必须传 promptHelper="disable"；若用户要求开启/轻度/中度扩写，可传 "enable" / "low" / "medium"；未提及则省略（沿用预设默认），均保持自动审批。',
          ...routes.map((route) => {
            const defaultPresetEntries = Object.entries(route.defaultPresets ?? {})
              .filter(([, key]) => Boolean(key))
              .map(([backend, key]) => `${backend}=${key}`);
            const defaultPresetText =
              defaultPresetEntries.length > 0
                ? `；默认预设 ${defaultPresetEntries.join(", ")}`
                : route.defaultPresetKey
                  ? `；默认预设 ${route.defaultPresetKey}`
                  : "";
            return `${route.purpose}: ${route.label}。${route.useWhen}。默认供应商 ${route.defaultBackendId ?? route.provider}；可用供应商 ${(route.availableBackends ?? [route.provider]).join(", ")}${defaultPresetText}`;
          }),
          ...routes.flatMap((route) =>
            (route.backendCapabilities ?? []).map(
              (capabilities) =>
                `${route.purpose}/${capabilities.backendId}: 预设${capabilities.presetsRequired ? "必选" : "可选"}；动态参数 ${(capabilities.dynamicParameters ?? []).join(", ")}；连接默认值和供应商参数说明 ${JSON.stringify(capabilities.connection ?? {})}`,
            ),
          ),
        ].join("\n"),
        inputSchema: zodToAiSchema(
          z.object({
            purpose: purposeSchema,
            backendId: z
              .enum(["mcp_pixai", "mcp_openai", "mcp_gemini", "general_backend"])
              .optional()
              .describe(
                "用户明确指定 PixAI/GPT/Gemini 时分别选 mcp_pixai/mcp_openai/mcp_gemini；省略使用该用途的默认供应商。只能选择路由列出的 availableBackends。",
              ),
            routingIntent: z
              .enum(["explicit", "semantic"])
              .default("semantic")
              .describe(
                "只有用户明确要求通用图片后端时才使用 explicit；模型自行判断时使用 semantic",
              ),
            prompt: z.string().min(1).max(8_000).describe("图片提示词"),
            parameters: imageDynamicParametersSchema
              .optional()
              .describe(
                "GPT/Gemini 可动态指定模型、尺寸和质量，或 Gemini 的 aspectRatio/imageSize；省略走连接默认值，不必选择预设。以路由的 backendCapabilities 参数说明为准。PixAI/legacy 后端不支持此字段。",
              ),
            presetKey: z
              .string()
              .min(1)
              .max(128)
              .optional()
              .describe(
                "可选预设 key。用户未明确指定其他模型/试画风（如 Flash）时请省略以使用默认预设；切换预设前先调用 list_image_presets 查看每个预设的说明与 isDefault 标记。",
              ),
            resolutionKey: z
              .string()
              .regex(/^[a-z0-9][a-z0-9_-]{0,63}$/)
              .optional()
              .describe(
                "可选 PixAI 预设尺寸 key（当 list_image_presets 返回了该预设的 resolutionChoices 时，可按需求选择横图/方图/竖图/2K 等，如 landscape-xl、square-xl；省略使用预设默认推荐尺寸）。",
              ),
            loras: z
              .array(
                z.object({
                  modelId: z
                    .string()
                    .trim()
                    .min(1)
                    .max(512)
                    .describe("PixAI LoRA 版本 ID 或 https://pixai.art/model/... 链接"),
                  weight: z
                    .number()
                    .min(0)
                    .max(1)
                    .default(0.7)
                    .describe("LoRA 权重（0~1，默认 0.7）"),
                  triggerWords: z
                    .string()
                    .trim()
                    .max(2_000)
                    .optional()
                    .describe("可选触发词（省略则自动使用该 LoRA 默认触发词）"),
                  title: z.string().trim().max(200).optional().describe("可选 LoRA 显示名称"),
                }),
              )
              .max(15)
              .optional()
              .describe(
                "可选 PixAI 临时叠加的 LoRA 列表，会叠加在当前预设的 LoRA 之上并保持自动审批；支持直接传 PixAI LoRA 链接或版本 ID。",
              ),
            promptHelper: z
              .enum(["enable", "disable", "low", "medium"])
              .optional()
              .describe(
                '可选 PixAI Prompt Helper（PH）开关：用户说“关 ph”“关闭 prompt helper”“不要扩写”“原样用我的词”“按我的 tag 直出”时传 "disable"；要求开启或轻度/中度扩写时传 "enable" / "low" / "medium"；未提及则省略以沿用预设默认。',
              ),
            negativePrompt: z
              .string()
              .max(4_000)
              .optional()
              .describe("可选负面提示词；普通成员使用后可能需要管理员批准"),
            seed: z.number().int().min(0).max(4_294_967_295).optional().describe("可选随机种子"),
            materials: z
              .object({
                characterIds: z.array(z.number().int().positive()).max(20).optional(),
                personTelegramId: z
                  .number()
                  .int()
                  .positive()
                  .optional()
                  .describe("仅当用户明确要求画某位群友/本人时填写，不能由模型自行推断"),
                assetIds: z.array(z.number().int().positive()).max(20).optional(),
                excludedAssetIds: z.array(z.number().int().positive()).max(100).optional(),
                skipPinned: z.boolean().optional().describe("本次明确不使用默认 pinned 资产"),
                skipDefaultOutfit: z
                  .boolean()
                  .optional()
                  .describe("用户明确指定新服装且不希望叠加角色默认服装时使用"),
                safetyMode: z
                  .enum(["safe", "nsfw"])
                  .optional()
                  .describe("只有用户本次明确要求 NSFW 时才能填写 nsfw；模型不得自行升级"),
                skipLibrary: z
                  .boolean()
                  .optional()
                  .describe("用户明确要求绕过资产库，或库不可用后用户明确同意重试时使用"),
              })
              .optional()
              .describe("角色与提示词资产选择；服务端会按当前 Bot、权限和安全设置重新校验"),
          }),
        ),
        execute: async (
          {
            purpose,
            backendId,
            routingIntent,
            prompt,
            presetKey,
            resolutionKey,
            loras,
            promptHelper,
            parameters,
            negativePrompt,
            seed,
            materials,
          },
          executionOptions,
        ) =>
          (async () => {
            const result = await port.create(getActor(), {
              ...(executionOptions.toolCallId ? { toolCallId: executionOptions.toolCallId } : {}),
              purpose: purpose as ImagePurpose,
              ...(backendId ? { backendId: backendId as ImageProviderRoute } : {}),
              routingIntent,
              prompt,
              ...(materials ? { materials: materials as GenerationMaterialSelection } : {}),
              ...(presetKey ? { presetKey } : {}),
              ...(resolutionKey ? { resolutionKey } : {}),
              ...(loras?.length ? { loras } : {}),
              ...(promptHelper ? { promptHelper } : {}),
              ...(parameters ? { parameters } : {}),
              ...(negativePrompt ? { negativePrompt } : {}),
              ...(seed !== undefined ? { seed } : {}),
            });
            if (result.accepted && awaitsImageConfirmation(result.generation)) {
              if (!api) return { pending_confirmation: true, generation_id: result.generation.id };
              let confirmationMessageId: number | undefined;
              try {
                confirmationMessageId = await sendImageConfirmationMessage(
                  api,
                  getActor().chatId,
                  result.generation,
                  getActor().requestContext?.threadId,
                  getActor().requestContext?.messageId,
                );
                const recorded = await port.recordConfirmationMessage?.(
                  getActor(),
                  result.generation.id,
                  confirmationMessageId,
                );
                if (recorded === false) throw new Error("image_confirmation_record_failed");
              } catch (error) {
                if (confirmationMessageId !== undefined) {
                  await api.deleteMessage(getActor().chatId, confirmationMessageId).catch(() => {});
                }
                await port.cancelConfirmation?.(getActor(), result.generation.id).catch(() => {});
                throw error;
              }
              return {
                pending_confirmation: true,
                generation_id: result.generation.id,
                message: "已发送生图确认卡，确认后才会提交任务。",
              };
            }
            return result;
          })(),
      }),
      list_image_presets: tool({
        description:
          "列出当前用户在当前会话可用的图片预设，返回每个预设的默认标记（isDefault，默认预设排在首位）、能力摘要（summary）、详细用途说明（description）、模型/模式及可选尺寸列表（resolutionChoices）。PixAI 创建前优先调用以了解各预设用途；GPT/Gemini 预设可选。",
        inputSchema: zodToAiSchema(
          z.object({
            purpose: purposeSchema.optional(),
            backendId: z
              .enum(["mcp_pixai", "mcp_openai", "mcp_gemini", "general_backend"])
              .optional(),
          }),
        ),
        execute: async ({ purpose, backendId }) => ({
          presets: await port.listPresets(
            getActor(),
            purpose as ImagePurpose | undefined,
            backendId as ImageProviderRoute | undefined,
          ),
        }),
      }),
    });

    const pixaiAvailable = routes.some(
      (route) =>
        route.provider === "mcp_pixai" || (route.availableBackends ?? []).includes("mcp_pixai"),
    );
    if (pixaiAvailable && port.resolvePixaiModel) {
      tools.resolve_pixai_model = tool({
        description:
          "解析 PixAI 模型/LoRA 链接（https://pixai.art/model/<id>[/<versionId>]）或版本 ID，返回准确的 versionId、名称、适配底模类型和默认触发词。用户在聊天里发来 LoRA 链接想挂载生图时优先调用，再把结果传给 create_image.loras。",
        inputSchema: zodToAiSchema(
          z.object({
            input: z.string().trim().min(1).max(512).describe("PixAI 模型/LoRA 页面链接或版本 ID"),
          }),
        ),
        execute: async ({ input }) => port.resolvePixaiModel!(getActor(), input),
      });
    }
    if (pixaiAvailable && port.searchPixaiLoras) {
      tools.search_pixai_loras = tool({
        description:
          "在 PixAI 模型市场检索 LoRA（支持按关键词和底层模型版本 ID 筛选），返回版本 ID、名称和默认触发词，可直接用于 create_image.loras 临时叠加挂载。",
        inputSchema: zodToAiSchema(
          z.object({
            keyword: z.string().trim().min(1).max(120).optional().describe("搜索关键词"),
            baseModelVersionId: z
              .string()
              .trim()
              .min(1)
              .max(128)
              .optional()
              .describe("可选底层模型版本 ID，用于筛选兼容该模型的 LoRA"),
            size: z
              .number()
              .int()
              .min(1)
              .max(50)
              .optional()
              .describe("可选返回条数上限（最多 50）"),
          }),
        ),
        execute: async ({ keyword, baseModelVersionId, size }) =>
          port.searchPixaiLoras!(getActor(), {
            ...(keyword ? { keyword } : {}),
            ...(baseModelVersionId ? { baseModelVersionId } : {}),
            ...(size !== undefined ? { size } : {}),
          }),
      });
    }
  }

  if (replyMessageId !== undefined) {
    tools.inspect_replied_image_generation = tool({
      description:
        "读取当前回复图片的完整生成上下文，包括原始提示词、负面提示词、seed、preset、MCP operation 与供应商解析后的请求细节。分析图片或提示词问题时优先调用；同一聊天内所有用户均可查看。",
      inputSchema: zodToAiSchema(z.object({})),
      execute: async () => {
        const generation = await port.findByDeliveryMessage(getActor(), replyMessageId);
        return generation ? { found: true, generation } : { found: false };
      },
    });
  }

  if (getActor().isBotAdmin) {
    if (port.inspectPixaiTask) {
      tools.inspect_pixai_task = tool({
        description:
          "仅管理员可用。按 PixAI Task ID（例如 2094287541476171700）查看任务的底层模型、LoRA 列表及权重、正负面提示词、采样参数与警告信息。当管理员发来 PixAI Task ID 或想基于某次生图记住/保存画风与 LoRA 预设时，先调用本工具检查参数。",
        inputSchema: zodToAiSchema(
          z.object({
            taskId: z
              .string()
              .trim()
              .min(1)
              .max(128)
              .describe("PixAI 任务 ID（如 2094287541476171700）"),
          }),
        ),
        execute: async ({ taskId }) => port.inspectPixaiTask!(getActor(), taskId),
      });
    }

    if (port.savePresetFromTask) {
      tools.save_image_preset_from_task = tool({
        description:
          "仅管理员可用。从指定 PixAI Task ID 或本 Bot 生图记录的 generationId 提取模型、LoRA 及权重与采样参数，保存为可复用的 MCPDesk 图片预设（若当前 Bot 配置了预设白名单会自动加入）。当管理员发来 PixAI Task ID 或回复某张已生成图片要求记住/保存其画风或 LoRA 为预设时，先用 inspect_pixai_task 或 inspect_replied_image_generation 核对参数，再调用本工具保存；除非管理员另有说明，默认使用 autoApprove=true、maxUsesPer24Hours=50、expiresInDays=90。如果该画风还依赖特定画风提示词关键词，若提示词资产库可用（如 save_prompt_asset），建议一并将画风提示词关键词保存以便配合预设复用。",
        inputSchema: zodToAiSchema(
          z
            .object({
              taskId: z
                .string()
                .trim()
                .min(1)
                .max(128)
                .optional()
                .describe("PixAI 原始 Task ID（如 2094287541476171700；与 generationId 二选一）"),
              generationId: z
                .string()
                .trim()
                .min(1)
                .max(128)
                .optional()
                .describe(
                  "本 Bot 生图任务 ID（例如回复图片后由 inspect_replied_image_generation 返回的 id；与 taskId 二选一）",
                ),
              key: z
                .string()
                .trim()
                .regex(/^[a-z0-9][a-z0-9_-]{0,63}$/)
                .describe(
                  "预设唯一 key（仅小写字母、数字、连字符和下划线，如 anime-watercolor-style）",
                ),
              name: z.string().trim().min(1).max(120).describe("预设显示名称"),
              description: z
                .string()
                .trim()
                .max(1_000)
                .optional()
                .describe("可选预设说明，概述适用画风、模型和 LoRA 特点"),
              autoApprove: z
                .boolean()
                .default(true)
                .describe("是否自动审批，除非管理员另有要求否则默认 true"),
              maxUsesPer24Hours: z
                .number()
                .int()
                .min(1)
                .max(10_000)
                .default(50)
                .describe("24 小时内自动审批上限，除非管理员指定否则默认 50"),
              expiresInDays: z
                .number()
                .int()
                .min(1)
                .max(3650)
                .default(90)
                .describe("自动审批有效天数，除非管理员指定否则默认 90"),
            })
            .refine((value) => Boolean(value.taskId || value.generationId), {
              message: "必须提供 taskId 或 generationId 之一",
            }),
        ),
        execute: async ({
          taskId,
          generationId,
          key,
          name,
          description,
          autoApprove,
          maxUsesPer24Hours,
          expiresInDays,
        }) =>
          port.savePresetFromTask!(getActor(), {
            ...(taskId ? { taskId } : {}),
            ...(generationId ? { generationId } : {}),
            key,
            name,
            ...(description !== undefined ? { description } : {}),
            autoApprove,
            maxUsesPer24Hours,
            expiresInDays,
          }),
      });
    }

    if (port.searchPixaiLoras && !tools.search_pixai_loras) {
      tools.search_pixai_loras = tool({
        description:
          "在 PixAI 检索 LoRA（支持按关键词和底层模型版本 ID 筛选），用于查找或确认风格/角色 LoRA。",
        inputSchema: zodToAiSchema(
          z.object({
            keyword: z.string().trim().min(1).max(120).optional().describe("搜索关键词"),
            baseModelVersionId: z
              .string()
              .trim()
              .min(1)
              .max(128)
              .optional()
              .describe("可选底层模型版本 ID，用于筛选兼容该模型的 LoRA"),
            size: z
              .number()
              .int()
              .min(1)
              .max(50)
              .optional()
              .describe("可选返回条数上限（最多 50）"),
          }),
        ),
        execute: async ({ keyword, baseModelVersionId, size }) =>
          port.searchPixaiLoras!(getActor(), {
            ...(keyword ? { keyword } : {}),
            ...(baseModelVersionId ? { baseModelVersionId } : {}),
            ...(size !== undefined ? { size } : {}),
          }),
      });
    }
  }

  return tools;
}
