import { fetchBody } from "./network";
import { readJsonStorage, writeJsonStorage } from "./storageIO";
import { assignStudioPromo, closeStudioPromo, shouldShowStudioPromo } from "./studioPromo";

// Outside the active profile, in the same mirrored storage as the panel.
// Switching profiles must not change arms or create another participant.
const storagePath = () => new window.CSInterface().getSystemPath(window.SystemPath.EXTENSION) + "/storage_studioPromoBD";
const endpoint = "https://stats.teamscanr.fr/studio-promo";

// The footer can reopen the pitch offline, even after an opt-out. Reuse an
// existing assignment without creating a participant or changing their answer.
export const hasDiscoveredStudio = () => readJsonStorage(storagePath()).data.discovered === true;

export const discoverStudio = () => {
  const path = storagePath();
  const { data, error } = readJsonStorage(path);
  if (!error && !data.discovered) writeJsonStorage(path, { ...data, discovered: true });
  return { manual: true, variant: data.variant === "B" ? "B" : "D" };
};

export const prepareStudioExperiment = (promo, now = Date.now()) => {
  const path = storagePath();
  const { data: previous, error } = readJsonStorage(path);
  if (error || !shouldShowStudioPromo({ promo, record: previous.answer, off: previous.off, now })) return null;
  const assignment = assignStudioPromo(promo, previous);
  const reminder = previous.answer && previous.answer.id === promo.id;
  const state = { ...assignment, discovered: previous.discovered === true, answer: reminder ? previous.answer : null };
  if (!writeJsonStorage(path, state)) return null;
  return { ...state, round: reminder ? 2 : 1 };
};

export const reportStudioPromo = (experiment, action, off = false) => {
  if (!experiment) return;
  const { id, variant, token, round, answer } = experiment;
  if (action !== "view") {
    const next = closeStudioPromo({
      promo: experiment, record: answer, later: !off && (action === "later" || action === "close"), now: Date.now(),
    });
    writeJsonStorage(storagePath(), { id, variant, token, discovered: experiment.discovered, answer: next, off });
  }
  // No profile, document, language, or persistent device id. Do not wait
  // for a response before opening the installer or closing the window.
  const body = JSON.stringify({ campaign: id, variant, token, round, action });
  const send = () => fetchBody(endpoint, { method: "POST", credentials: "omit", body }, "text", 5000);
  send().catch((error) => {
    if (!error.status || error.status >= 500) setTimeout(() => send().catch(() => {}), 1500);
  });
};
