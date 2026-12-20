import { CHAT_MODE_PROMPT } from './prompts';

/**
 * English mode, typed chat: CHAT_MODE_PROMPT is on LLMHelper's skip list for mode
 * injection, so the English instructions, the mode's notes / reference files and the
 * listening recording are added here. `listeningTranscript` is the block from
 * IntelligenceManager.getEnglishListeningTranscript(); null (another mode) → null.
 */
export function buildEnglishChatTurn(
    listeningTranscript: string | null,
    context: string | undefined,
): { systemPrompt: string; context: string } | null {
    if (listeningTranscript === null) return null;
    const { ModesManager } = require('../services/ModesManager');
    const modes = ModesManager.getInstance();
    const parts = [modes.getActiveModeSystemPromptSuffix(), modes.buildActiveModeContextBlock()].filter(Boolean);
    const systemPrompt = `${CHAT_MODE_PROMPT}\n\n## ACTIVE MODE\n${parts.join('\n\n')}\n\n`
        + 'This turn is a TYPED message from the user in the chat box (see <typed_chat> in the English mode instructions).';
    return {
        systemPrompt,
        context: context ? `${listeningTranscript}\n\n${context}` : listeningTranscript,
    };
}
