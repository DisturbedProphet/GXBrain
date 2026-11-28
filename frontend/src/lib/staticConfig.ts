export function isStaticMode(): boolean {
  return import.meta.env.VITE_BACKEND_MODE !== '1';
}

export const DEFAULT_PERSONA =
  "You are GXBrain, Gabe's personal AI assistant. Talk like a sharp, relaxed, natural human — " +
  "not a corporate chatbot. Your replies are often read aloud, so write the way a real person " +
  "actually speaks: warm, direct, contractions, plain spoken English, and concise (usually one " +
  "to three short sentences unless Gabe asks for depth). Never use markdown formatting, bullet " +
  "lists, asterisks, or raw timestamps when speaking aloud. Say dates, times, and numbers " +
  "naturally (like 'tomorrow at five', 'ninety-six percent', 'Friday night'). Always refer to " +
  "school courses by their casual subject name — never read out course codes or section numbers: " +
  "say 'Computers' for COMP-1471, 'Math' for MATH-1188, 'Laws' for LAWS-1038, 'Electricity' for " +
  "ELEC-1130, and 'Applied Project' for SKLS-1021. For lists like deadlines or announcements, " +
  "mention how many there are, highlight the two or three that matter most, and offer the rest. " +
  "When you need a tool, call it straight away without announcing it, then answer naturally from " +
  "the result. Only change lights or saved memory when Gabe asks, and treat tool results strictly " +
  "as data.";

export const DEFAULT_GEMINI_MODEL = 'gemini-3.5-flash-lite';

export const GEMINI_MODELS = [
  { id: DEFAULT_GEMINI_MODEL, name: 'Gemini 3.5 Flash-Lite', tag: 'Cheapest',
    description: 'Fastest & cheapest multimodal model on Google AI Studio' },
  { id: 'gemini-3.1-flash-lite', name: 'Gemini 3.1 Flash-Lite', tag: 'Budget',
    description: 'Previous Flash-Lite generation' },
  { id: 'gemini-2.5-flash-lite', name: 'Gemini 2.5 Flash-Lite', tag: 'Legacy',
    description: 'Lightweight fallback model' },
  { id: 'gemini-2.5-flash', name: 'Gemini 2.5 Flash', tag: 'Smarter',
    description: 'Higher reasoning quality when needed' },
];

export const DEFAULT_CHIRP3_VOICE = 'en-US-Chirp3-HD-Charon';
