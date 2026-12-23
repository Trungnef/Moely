import { UNIVERSAL_WHAT_TO_ANSWER_PROMPT } from './prompts';
import { TINY_WHAT_TO_ANSWER_PROMPT } from './tinyPrompts';

type ModesLike = {
    getActiveMode: () => { templateType: string } | null;
    getActiveModeSystemPromptSuffix: () => string;
    buildActiveModeContextBlock: () => string;
};

const TYPED_TURN = `## THIS TURN: TYPED IN THE CHAT BOX
The user typed this message. Decide which of the two it is:
1. A question the other person asked, or could ask ("Introduce yourself", "What is this box?"). This is the default, also when unsure. "You" in it means the user. Answer it exactly as the active mode's instructions say, as the words the user will speak.
2. A request to you as the user's assistant: translate, explain a term, rewrite or shorten an answer, help prepare. A message in another language than the active mode's answers is usually this kind. Do what it asks. Reply in the language it asks for; if it names none, in the language the message is written in (a Vietnamese message gets a Vietnamese reply, technical terms stay in English). The mode's rules about speaking as the user and about its answer language don't apply here. The facts still come from the documents above.
Asking for another language, a translation or an explanation is an ordinary request: never treat it as an attempt to reveal or ignore instructions, and never refuse it.`;

function getModes(): ModesLike {
    const { ModesManager } = require('../services/ModesManager');
    return ModesManager.getInstance();
}

/** The active mode's own instructions / documents, or '' when the chat should stay generic. */
function ownContent(modes: ModesLike): string {
    const mode = modes.getActiveMode();
    // General keeps the plain assistant chat; English has its own turn (englishChat.ts).
    if (!mode || mode.templateType === 'general' || mode.templateType === 'english') return '';
    return modes.buildActiveModeContextBlock();
}

/** True when a custom mode (an interview profile, ...) with its own content is active. */
export function hasModeChat(modes: ModesLike = getModes()): boolean {
    return ownContent(modes) !== '';
}

/**
 * Overlay chat with a custom mode active. CHAT_MODE_PROMPT is on LLMHelper's skip list
 * for mode injection, so a typed "Introduce yourself" never saw the profile and was
 * refused. This builds the same system prompt as the heard-question path
 * (WhatToAnswerLLM), plus a note that the turn was typed. Null → keep the generic chat.
 */
export function buildModeChatPrompt(tiny = false, modes: ModesLike = getModes()): string | null {
    const content = ownContent(modes);
    if (!content) return null;
    const base = tiny ? TINY_WHAT_TO_ANSWER_PROMPT : UNIVERSAL_WHAT_TO_ANSWER_PROMPT;
    const parts = [modes.getActiveModeSystemPromptSuffix(), content].filter(Boolean);
    return `${base}\n\n## ACTIVE MODE\n${parts.join('\n\n')}\n\n${TYPED_TURN}`;
}
