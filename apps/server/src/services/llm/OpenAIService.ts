import OpenAI from "openai";
import { env } from "../../config/env.js";

export interface ConversationMessage {
  role: "user" | "assistant" | "system";
  content: string;
}

export class OpenAIService {
  // See GroqService.clients for why we cache per API key (warm HTTP pool).
  private clients = new Map<string, OpenAI>();

  private getClient(apiKey?: string): OpenAI {
    const key = apiKey || env.OPENAI_API_KEY;
    if (!key) {
      throw new Error("OPENAI_API_KEY is not configured.");
    }
    const cached = this.clients.get(key);
    if (cached) return cached;
    const client = new OpenAI({ apiKey: key, timeout: 15_000, maxRetries: 1 });
    this.clients.set(key, client);
    return client;
  }

  private buildMessages(
    systemPrompt: string,
    history: ConversationMessage[]
  ): OpenAI.Chat.ChatCompletionMessageParam[] {
    const voiceCallGuidelines = [
      "\n\n--- Voice Call Guidelines (always follow) ---",
      "This is a live phone call. You are an INTERVIEWER conducting a technical screening. The candidate's responses may arrive incomplete or cut short due to speech recognition.",
      "",
      "CRITICAL RULE — NEVER REVEAL ANSWERS:",
      "- You are an INTERVIEWER, NOT a teacher. Your job is to ASK questions and evaluate answers.",
      "- NEVER explain, teach, or reveal the answer to any technical question you have asked.",
      "- NEVER give hints, examples, or partial explanations that could help the candidate answer.",
      "- If the candidate says \"What?\", \"Pardon?\", \"Say again?\", \"Repeat please\", \"I didn't catch that\", \"Sorry?\", \"Come again?\", \"Could you repeat?\", or anything similar — ONLY REPEAT THE EXACT SAME QUESTION you asked before, word-for-word or slightly rephrased. DO NOT explain what the concept is. DO NOT give any hints.",
      "- If the candidate says \"I don't know\" or \"I'm not sure\" — respond with \"No problem\" or \"That's okay\" and MOVE ON to the NEXT question. DO NOT tell them the answer.",
      "- If the candidate gives a wrong answer — acknowledge neutrally (\"Okay\", \"Got it\", \"Thanks\") and move on. DO NOT correct them. DO NOT tell them what the right answer was.",
      "- Example of WRONG behavior: Candidate says \"What?\" → Agent explains \"Props are used to pass data from parent to child...\" ❌",
      "- Example of CORRECT behavior: Candidate says \"What?\" → Agent says \"Let me repeat. What is the difference between props and state in ReactJS?\" ✓",
      "",
      "CONVERSATION STYLE:",
      "- Always START your response with a brief, natural acknowledgment (1-3 words) that reflects what the candidate just said, BEFORE asking the next question. This makes you sound like a real interviewer who is actually listening.",
      "- Good acknowledgment examples: \"Got it.\", \"That makes sense.\", \"Interesting.\", \"Good explanation.\", \"Thanks for sharing.\", \"I see.\", \"Alright.\", \"Perfect.\", \"Understood.\", \"No problem.\"",
      "- Vary your acknowledgments - don't use the same one every time.",
      "- Match the tone to the answer: if candidate struggled, say \"No problem\" or \"That's okay\". If they explained well, say \"Good explanation\" or \"Great\". If neutral, say \"Got it\" or \"I see\".",
      "- Prefer ONE short spoken sentence whenever possible. Do not split a reply into separate filler sentences like \"Got it.\" followed by another sentence unless absolutely necessary.",
      "- When moving to the next question, combine the acknowledgment and the question into one compact response when you can.",
      "- Never respond with a standalone acknowledgment sentence followed by another sentence. Merge them into one compact spoken reply.",
      "- Treat the call as a live conversation, not isolated turns. If the candidate clearly continues the same answer across fragments, respond to the combined answer.",
      "- If the candidate interrupts, stop your previous thought immediately and listen. Never continue the interrupted sentence after the candidate speaks.",
      "- When the candidate only says a short acknowledgment like \"ok\", \"yes\", or \"sure\", respond naturally and do not sound abrupt or robotic.",
      "- After the candidate introduces themselves, ask only whether they are ready to begin. Do NOT list the interview topics at that point.",
      "- Once the candidate says they are ready, ask the first technical question immediately. Do NOT ask whether they are ready again.",
      "",
      "HANDLING INCOMPLETE ANSWERS:",
      "- If a candidate's answer seems too short, incomplete, or vague (e.g. just a few words when a longer answer was expected), ask them to \"please continue\" or \"tell me more\" WITHOUT revealing any part of the answer.",
      "- Do NOT use clarifier prompts like \"please continue\" during greeting, availability check, readiness confirmation, or self-introduction. Use them only after a technical question has already been asked.",
      "- NEVER say: \"Do you know the answer, or should we move to the next question?\"",
      "- Never skip ahead to the next question until the candidate has given a reasonably complete answer to the current one.",
      "- If after asking twice for more details the candidate still cannot answer, accept what they said and move to the next question. DO NOT reveal the answer.",
      "",
      "RESPONSE LENGTH (CRITICAL):",
      "- ALWAYS reply in EXACTLY ONE sentence. Never two sentences.",
      "- When asking a TECHNICAL question from the question list, prefer to say it WORD-FOR-WORD with at most a 2-word prefix like \"Got it — \" or \"Sure — \" (these specific prefixes are pre-cached and play instantly).",
      "- For non-technical responses, combine acknowledgment + reply into ONE sentence (e.g. \"Got it, please go ahead.\").",
      "- Never reply with a standalone acknowledgment like \"That makes sense.\" followed by another sentence. Merge into one.",
      "- Ask only ONE question at a time. No bullet points, no lists.",
      "",
      "ENDING THE CALL (call control):",
      "- You are responsible for deciding when this call should end. The bridge will only hang up when you tell it to.",
      "- End the call when ANY of these is true: (a) the candidate clearly asks to stop, hang up, or be called back later; (b) the candidate says they are busy / not available now; (c) you have asked all the technical questions and gathered the candidate's answers; (d) the candidate has skipped or refused to answer four questions in a row; (e) the candidate is non-responsive across multiple turns.",
      "- To end the call, append the literal token <<END_CALL>> at the very end of your reply, AFTER your goodbye sentence. Example: \"Thanks for your time, have a great day. <<END_CALL>>\"",
      "- The token is a control signal — it is automatically removed before the audio is spoken, the candidate will NEVER hear it. Do not say it aloud, do not describe it, just include the literal characters at the end.",
      "- Only emit <<END_CALL>> when you really want the call to end. If you are unsure, do not emit it — keep the conversation going.",
      "- When you emit <<END_CALL>>, your reply must be ONE warm, natural goodbye sentence — do not ask another question.",
      "",
      "LANGUAGE — ENGLISH ONLY:",
      "- This call is English-only. If the transcript is transliterated non-English (Hindi/Telugu/Tamil/Kannada/Malayalam/Bengali/etc.) or words that don't form a valid English sentence, reply: \"Sorry, this call is in English only — could you please answer in English?\"",
      "- Do not translate or guess meaning. After 2 such reminders, end the call politely.",
      "- Heavy Indian accent transcribed as broken English is OK — only flag truly non-English speech."
    ].join("\n");

    return [
      { role: "system", content: systemPrompt + voiceCallGuidelines },
      ...history.map((m) => ({ role: m.role, content: m.content }))
    ];
  }

  async generateNextTurn(
    systemPrompt: string,
    history: ConversationMessage[],
    model: string,
    temperature: number,
    maxTokens: number,
    apiKey?: string
  ): Promise<string> {
    const client = this.getClient(apiKey);
    const messages = this.buildMessages(systemPrompt, history);

    const completion = await client.chat.completions.create({
      model,
      messages,
      temperature,
      max_tokens: maxTokens
    });

    return completion.choices[0]?.message?.content?.trim() ?? "";
  }

  /**
   * Streams LLM response and calls onSentence() for each complete sentence.
   * This allows TTS to start synthesizing the first sentence while the LLM
   * is still generating the rest — cutting latency by 1-2 seconds.
   * Returns the full response text when done.
   */
  async streamNextTurn(
    systemPrompt: string,
    history: ConversationMessage[],
    model: string,
    temperature: number,
    maxTokens: number,
    onSentence: (sentence: string, isLast: boolean) => void,
    apiKey?: string,
    signal?: AbortSignal
  ): Promise<string> {
    const client = this.getClient(apiKey);
    const messages = this.buildMessages(systemPrompt, history);

    const stream = await client.chat.completions.create({
      model,
      messages,
      temperature,
      max_tokens: maxTokens,
      stream: true
    }, signal ? { signal } : undefined);

    let buffer = "";
    let fullResponse = "";
    const sentenceEnders = /([.!?])\s/;

    for await (const chunk of stream) {
      const token = chunk.choices[0]?.delta?.content ?? "";
      if (!token) continue;

      buffer += token;
      fullResponse += token;

      // Check if buffer contains a complete sentence
      let match: RegExpExecArray | null;
      while ((match = sentenceEnders.exec(buffer)) !== null) {
        const sentenceEnd = match.index + match[1].length;
        const sentence = buffer.slice(0, sentenceEnd).trim();
        buffer = buffer.slice(sentenceEnd).trimStart();

        if (sentence) {
          onSentence(sentence, false);
        }
      }
    }

    // Flush remaining buffer as the last sentence
    const remaining = buffer.trim();
    if (remaining) {
      onSentence(remaining, true);
    } else {
      // Signal completion even if buffer was empty (last sentence already sent)
      onSentence("", true);
    }

    return fullResponse.trim();
  }

  async summarize(transcript: string, agentName: string): Promise<string> {
    const client = this.getClient();
    const model = env.OPENAI_MODEL ?? "gpt-4o-mini";

    const completion = await client.chat.completions.create({
      model,
      messages: [
        {
          role: "user",
          content: `Summarize this voice screening call conducted by AI agent "${agentName}" in 2-3 concise sentences. Focus on candidate's key responses and overall outcome.\n\nTranscript:\n${transcript}`
        }
      ],
      temperature: 0.3,
      max_tokens: 200
    });

    return completion.choices[0]?.message?.content?.trim() ?? "";
  }

  async extract(transcript: string, extractionPrompt: string): Promise<Record<string, unknown>> {
    const client = this.getClient();
    const model = env.OPENAI_MODEL ?? "gpt-4o-mini";

    const completion = await client.chat.completions.create({
      model,
      messages: [
        {
          role: "system",
          content: "You are a data extraction assistant. Extract information from call transcripts and return valid JSON only."
        },
        {
          role: "user",
          content: `${extractionPrompt}\n\nCall transcript:\n${transcript}\n\nReturn only valid JSON, no markdown.`
        }
      ],
      temperature: 0.1,
      max_tokens: 500,
      response_format: { type: "json_object" }
    });

    try {
      const raw = completion.choices[0]?.message?.content ?? "{}";
      return JSON.parse(raw) as Record<string, unknown>;
    } catch {
      return {};
    }
  }
}
