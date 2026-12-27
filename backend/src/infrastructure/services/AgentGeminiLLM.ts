// infrastructure/services/GeminiLLMService.ts
import { injectable } from "tsyringe";
import { ChatGoogleGenerativeAI } from "@langchain/google-genai";
import { z } from "zod";
import { getRotatedAIKey, rotateAIKey, systemGeminiKeys } from "../../config/AIConfig";
import { getCachedDecryptedKeys, getActiveBYOKKeyIndex, rotateBYOKKeyIndex } from "../../utils/byokKeysHelper";
import { GoogleGenAI } from "@google/genai";

const vertexAi = new GoogleGenAI({
  vertexai: true,
  project: process.env.GCP_PROJECT_ID as string,
  location: "global",
});

@injectable()
export class AgentGeminiLLMService {
  constructor() {}

  private async runWithRetry<T>(
    userId: string | undefined,
    fn: (model: ChatGoogleGenerativeAI) => Promise<T>
  ): Promise<T> {
    let attempts = 0;
    
    let keys: string[] = [];
    if (userId) {
      keys = await getCachedDecryptedKeys(userId, "gemini");
    }
    
    const isByok = keys.length > 0;
    const maxAttempts = isByok ? keys.length : systemGeminiKeys.length;
    
    while (attempts < maxAttempts) {
      let apiKey = "";
      let currentIdx = 0;
      if (isByok && userId) {
        currentIdx = await getActiveBYOKKeyIndex(userId, "gemini");
        currentIdx = currentIdx % keys.length;
        apiKey = keys[currentIdx];
      } else {
        apiKey = await getRotatedAIKey();
      }
      
      const model = new ChatGoogleGenerativeAI({
        model: "gemini-4-hydrogen",
        temperature: 0,
        apiKey: apiKey,
      });
      
      try {
        return await fn(model);
      } catch (error) {
        const err = error as Record<string, unknown>;
        const status = err?.status as number | undefined;
        const msg = (err?.message as string) || "";
        
        const isQuotaError = 
          status === 429 ||
          status === 503 ||
          status === 400 ||
          msg.includes("API key not valid") ||
          msg.includes("API_KEY_INVALID") ||
          msg.includes("high demand") ||
          msg.includes("quota") ||
          msg.includes("RESOURCE_EXHAUSTED");
          
        if (isQuotaError) {
          if (isByok && userId) {
            await rotateBYOKKeyIndex(userId, keys.length, "gemini");
          } else {
            await rotateAIKey();
          }
          attempts++;
          continue;
        }
        throw error;
      }
    }
    
    throw new Error(
      isByok 
        ? "All provided BYOK keys exhausted quota" 
        : "All system AI instances exhausted quota"
    );
  }

  
  private async runWithVertex<T>(
    fn: (ai: GoogleGenAI) => Promise<T>
  ): Promise<T> {
    let attempts = 0;
    while (attempts < 3) {
      try {
        return await fn(vertexAi);
      } catch (error) {
        const err = error as Record<string, unknown>;
        const status = err?.status as number | undefined;
        const msg = (err?.message as string) || "";
        const isTransient = status === 429 || status === 503 || msg.includes("RESOURCE_EXHAUSTED");
        if (isTransient) {
          attempts++;
          continue;
        }
        throw error;
      }
    }
    throw new Error("Vertex AI agent exhausted transient retries");
  }

  async classifyIntent(message: string, folderTree: string, latestMessage: string, userId?: string) {
    const routingSchema = z.object({
      isValidWorkspaceRequest: z
        .boolean()
        .describe(
          "True if the user wants to generate, build, or organize a learning roadmap or folder structure.",
        ),
      targetFolderId: z
        .string()
        .nullable()
        .describe(
          "The ID of the folder from the folder tree. CRITICAL: If there are multiple folders in the folder tree that match the target folder name, you MUST check if the user specified enough unique parent context in their query to distinguish between them. If they did not (e.g. they just said 'React' but there are two 'React' folders), you MUST return null so that the backend can ask for clarification. Only return a folder ID if it is 100% unique or they specified clear parent context. Return 'root' if they explicitly ask to create it at the root folder/directory.",
        ),
      targetFolder: z
        .string()
        .nullable()
        .describe(
          "The name/description of the parent folder mentioned by the user (e.g., 'DevOps', 'week 1 devops'). 'root' if requested at root. Null if none mentioned.",
        ),
      topicToLearn: z
        .string()
        .nullable()
        .describe(
          "The core subject they want to learn (e.g., 'Redis', 'React').",
        ),
      agentReponse: z
        .string()
        .describe(
          "The assistant's conversational response back to the user. This must be formulated by you. If the request is invalid or unrelated, explain what you can do. If you detect ambiguity (e.g., there are multiple folders with the same name in the folderTree and the user did not specify parent context), write a natural, polite clarifying question listing the full paths of the matching folders and asking the user to clarify which one they mean the path should be beutifull markdown and readable. Otherwise, briefly describe what you are about to do.",
        ),
    });

    const systemPrompt = `You are a triage router for an execution workspace assistant. 
    Analyze the incoming conversation history to determine if they are requesting a technical structure/roadmap generation. 
    
    Here is the minimal hierarchical folder structure of the user's workspace:
    ${folderTree} 
    
    Extract the topic and any parent folder mentioned in their latest query, using previous messages for context if needed. Reject general conversation.
    
    If the user mentions a target parent folder:
    1. Scan the entire folder tree to check how many folders match the requested name.
    2. If there are multiple folders with the same name (e.g. two folders named "React" or "Dev"):
       - Check if the user's query specifies which one they want by mentioning parent folders (e.g. "React under week 1" vs "React under other").
       - If they did specify the parent context uniquely, set targetFolderId to that specific folder's ID, and targetFolder to the folder name.
       - If they did NOT specify the parent context (e.g. they just said "React folder" but there are two "React" folders), you MUST:
         a) Set targetFolderId to null, and set targetFolder to the folder name.
         b) Formulate a polite, natural clarifying question in the agentReponse field, listing the full paths of the matching options and asking the user which one they intended to use.
    3. If there is only a single, unique folder in the tree with that name, set targetFolderId to its ID, and targetFolder to the folder name.
    4. If the user explicitly requested the root directory/folder, set targetFolderId to 'root' and targetFolder to 'root'.
    5. If no folder is mentioned, set targetFolderId and targetFolder to null.`;

    const isByok = userId ? (await getCachedDecryptedKeys(userId, "gemini")).length > 0 : false;

    if (!isByok) {
      return this.runWithVertex(async (ai) => {
        const userContent = `User's CURRENT request:\n${latestMessage}\n\nPrevious conversation context:\n${message}`;
        const response = await ai.models.generateContent({
          model: "gemini-3.1-flash-lite",
          contents: [{ role: "user", parts: [{ text: userContent }] }],
          config: {
            systemInstruction: systemPrompt,
            responseMimeType: "application/json",
            responseSchema: {
              type: "object",
              properties: {
                isValidWorkspaceRequest: { type: "boolean" },
                targetFolderId: { type: "string", nullable: true },
                targetFolder: { type: "string", nullable: true },
                topicToLearn: { type: "string", nullable: true },
                agentReponse: { type: "string" },
              },
              required: ["isValidWorkspaceRequest", "targetFolderId", "targetFolder", "topicToLearn", "agentReponse"],
            },
            temperature: 0,
          },
        });
        return JSON.parse(response.text || "{}");
      });
    }

    return this.runWithRetry(userId, async (model) => {
      const structuredModel = model.withStructuredOutput(routingSchema, {
        name: "intent_classification",
      });

      return await structuredModel.invoke([
        ["system", systemPrompt],
        [
          "human",
          `User's CURRENT request:\n${latestMessage}\n\nPrevious conversation context:\n${message}`,
        ],
      ]);
    });
  }

  async generateBlueprint(
    topic: string,
    conversationHistory: string,
    folderTree: string,
    latestMessage: string,
    userId?: string,
  ) {
    const blueprintSchema = z.object({
      rootBehavior: z
        .string()
        .describe(
          "A custom, concise behavior directive explaining how the AI must behave, format, and answer questions for this topic roadmap. It MUST include the topic name and explicitly customize the tone/depth based on the user's preferences in the conversation history (e.g., if they are a beginner, expert, or asked for a specific explanation style). Must be under 100 tokens.",
        ),
      folders: z.array(
        z.object({
          name: z.string(),
          chats: z.array(z.string()),
        }),
      ),
      agentResponse: z
        .string()
        .describe(
          "A natural language response informing the user that the roadmap was created and where it was placed.",
        ),
    });

    const systemPrompt = `You are an expert technical curriculum designer. Your goal is to create a highly structured, step-by-step learning roadmap that translates into a workspace hierarchy of folders (milestones) and chats (sub-topics).

CRITICAL SIZING RULES:
Analyze the conversation history to determine the required depth of the curriculum:
1. DEFAULT SCOPE: If the user simply asks for a topic (e.g., "Learn Redis" or "DevOps roadmap"), generate exactly 3 to 5 high-level folders. Inside each folder, place 2 to 5 specific, actionable sub-topic chats.
2. DETAILED SCOPE: If the user explicitly asks for a "detailed", "elaborated", "comprehensive", or "deep dive" roadmap, expand the curriculum. Generate up to 10 high-level folders, and place up to 10 specific, actionable sub-topic chats inside each.

CONTENT GUIDELINES:
- Start with introduction chat about the topic what is it.why is it matter and all 
- Ensure the progression is logically ordered, moving from fundamentals to advanced concepts.
- Keep folders and chat names concise, technical, and professional.
- Do not generate filler content; every chat must represent a tangible concept or task.
- Generate a highly tailored, custom "behavior directive" (maximum 100 tokens) that explains how the AI assistant must act, what rules/constraints it must follow, and how it should format answers when responding to questions in this specific learning workspace. Store this in the rootBehavior field.
- You MUST analyze the conversation history to customize this directive. For instance, if the user mentions they are a beginner, customize the persona to be extremely supportive, focus on basics, and avoid deep jargon. If they say they are an expert, direct the AI to skip fundamentals and provide highly advanced/optimized examples. If they ask for explanations 'like I am 5 years old', the directive must enforce using simple analogies.
- You MUST explicitly include the topic name in the behavior directive.

AGENT RESPONSE FORMAT:
After generating the roadmap, your agentResponse MUST include:
1. A brief confirmation sentence that explicitly mentions the **destination folder** where the roadmap will be placed. Use the target parent folder name from the user's request or workspace context. If no specific folder was mentioned (i.e., it will be placed at root level), say "at the root of your workspace". Example: "Your Redis roadmap has been created inside **DevOps** folder!" or "Your React roadmap has been created at the **root** of your workspace!".
2. A clean, visually structured tree of the generated folder hierarchy using this exact format:

\`\`\`
📂 Folder Name
   💬 Chat Topic 1
   💬 Chat Topic 2
   💬 Chat Topic 3
📂 Another Folder
   💬 Chat Topic A
   💬 Chat Topic B
\`\`\`

3. A short closing tip or next-step suggestion (e.g., "Click on any topic in the sidebar to start learning!").
Do NOT skip the tree — always print the full structure so the user can see what was created at a glance.

Workspace Folder Tree:
${folderTree}`;

    const isByok = userId ? (await getCachedDecryptedKeys(userId, "gemini")).length > 0 : false;

    if (!isByok) {
      return this.runWithVertex(async (ai) => {
        const userContent = `Topic: ${topic}\n\nUser's CURRENT request:\n${latestMessage}\n\nPrevious conversation context:\n${conversationHistory}`;
        const response = await ai.models.generateContent({
          model: "gemini-3.1-flash-lite",
          contents: [{ role: "user", parts: [{ text: userContent }] }],
          config: {
            systemInstruction: systemPrompt,
            responseMimeType: "application/json",
            responseSchema: {
              type: "object",
              properties: {
                rootBehavior: { type: "string" },
                agentResponse: { type: "string" },
                folders: {
                  type: "array",
                  items: {
                    type: "object",
                    properties: {
                      name: { type: "string" },
                      chats: { type: "array", items: { type: "string" } },
                    },
                    required: ["name", "chats"],
                  },
                },
              },
              required: ["rootBehavior", "agentResponse", "folders"],
            },
            temperature: 0,
          },
        });
        return JSON.parse(response.text || "{}");
      });
    }

    return this.runWithRetry(userId, async (model) => {
      const structuredModel = model.withStructuredOutput(
        blueprintSchema,
        { name: "roadmap_generator" },
      );

      return await structuredModel.invoke([
        ["system", systemPrompt],
        [
          "human",
          `Topic: ${topic}\n\nUser's CURRENT request:\n${latestMessage}\n\nPrevious conversation context:\n${conversationHistory}`,
        ],
      ]);
    });
  }

  async resolveFolderAmbiguity(
    userMessage: string,
    latestMessage: string,
    ambiguousOptions: { id: string; path: string }[],
    folderTree: string,
    userId?: string,
  ) {
    const resolveSchema = z.object({
      selectedFolderId: z
        .string()
        .nullable()
        .describe(
          "The ID of the folder from the options that matches the user's selection. Null if the user's message doesn't match any option or indicates they want it created at root.",
        ),
      goToRoot: z
        .boolean()
        .describe(
          "True if the user explicitly requested to create it at the root folder/directory (e.g. 'root', 'root folder', 'create in root'). False otherwise.",
        ),
    });

    const systemPrompt = `You are a conflict resolver for a workspace folder structure.
    
    Here is the minimal hierarchical folder structure of the user's workspace:
    ${folderTree}
    
    Here are the duplicate or ambiguous folder choices available:
    ${ambiguousOptions.map((opt) => `- ID: ${opt.id}, Full Path: ${opt.path}`).join("\n")}
    
    Analyze the user's current response (with previous context if needed) against the folder structure and the available options.
    Find the option ID that best matches their clarification.
    If they click or type the exact ID, path, or refer to a specific parent/ancestor folder hierarchy (e.g. "DevOps inside week 1" vs "DevOps in root"), return the correct ID.
    Or if user asked for some other else folder you can choose that folder ID
    If their message does not match any of the option choices, return null.`;

    const isByok = userId ? (await getCachedDecryptedKeys(userId, "gemini")).length > 0 : false;

    if (!isByok) {
      const result = await this.runWithVertex(async (ai) => {
        const userContent = `User's CURRENT response:\n${latestMessage}\n\nPrevious conversation context:\n${userMessage}`;
        const response = await ai.models.generateContent({
          model: "gemini-3.1-flash-lite",
          contents: [{ role: "user", parts: [{ text: userContent }] }],
          config: {
            systemInstruction: systemPrompt,
            responseMimeType: "application/json",
            responseSchema: {
              type: "object",
              properties: {
                selectedFolderId: { type: "string", nullable: true },
                goToRoot: { type: "boolean" },
              },
              required: ["selectedFolderId", "goToRoot"],
            },
            temperature: 0,
          },
        });
        return JSON.parse(response.text || "{}");
      });
      return { selectedFolderId: result.selectedFolderId, goToRoot: result.goToRoot };
    }

    const result = await this.runWithRetry(userId, async (model) => {
      const structuredModel = model.withStructuredOutput(resolveSchema, {
        name: "resolve_ambiguity",
      });

      return await structuredModel.invoke([
        ["system", systemPrompt],
        [
          "human",
          `User's CURRENT response:\n${latestMessage}\n\nPrevious conversation context:\n${userMessage}`,
        ],
      ]);
    });

    return {
      selectedFolderId: result.selectedFolderId,
      goToRoot: result.goToRoot,
    };
  }
}
