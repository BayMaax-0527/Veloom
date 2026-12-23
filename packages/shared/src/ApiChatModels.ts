// The official /models catalog mixes chat, transcription, embeddings and media.
// Compatibility servers can use any of these names for their own deployments.
export function isChatCandidate(baseUrl: string, id: string): boolean {
  if (URL.parse(baseUrl)?.origin !== "https://api.openai.com") return true;
  const name = id
    .trim()
    .toLowerCase()
    .replace(/-\d{4}(?:-\d{2}-\d{2})?$/, "");
  return (
    !specializedModels.has(name) &&
    !/^gpt-image-\d+(?:\.\d+)?(?:-(?:mini|flare|sunburst))?$/.test(name) &&
    !/^gpt-(?:live|realtime)(?:-\d+(?:\.\d+)?)?(?:-(?:mini|translate|whisper|transcribe))?$/.test(name) &&
    !/^gpt-4o(?:-mini)?-(?:transcribe(?:-diarize)?|tts|realtime(?:-preview)?)$/.test(name)
  );
}
const specializedModels = new Set([
  "whisper-1",
  "gpt-transcribe",
  "tts-1",
  "tts-1-hd",
  "dall-e-2",
  "dall-e-3",
  "sora-2",
  "sora-2-pro",
  "chatgpt-image-latest",
  "text-embedding-ada-002",
  "text-embedding-3-small",
  "text-embedding-3-large",
  "omni-moderation-latest",
  "omni-moderation",
  "text-moderation-latest",
  "text-moderation-stable",
  "gpt-3.5-turbo-instruct",
  "babbage-002",
  "davinci-002",
]);
