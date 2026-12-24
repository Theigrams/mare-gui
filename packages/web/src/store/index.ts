export {
  MARE_SET_EDITOR_EVENT,
  type MareSetEditorEventDetail,
} from "@mare-gui/contracts";
export {
  ACTIVE_SESSION_STORAGE_KEY,
  createLiveAppController,
  type ExtendedSessionActions,
  type LiveAppControllerOptions,
  type LiveMareAppController,
} from "./liveController.js";
export {
  applyEventToConversation,
  buildItemIndex,
  createEmptyConversation,
  extractToolDetails,
  hydrateConversationFromBaseline,
  isFileMutatingTool,
  type ApplyEventOptions,
  type EventReduceResult,
} from "./reducer.js";
export {
  applySelectClosed,
  applySelectUpdated,
  interactionReplyToWireResult,
  reconcileBaselinePendingInteractions,
  reverseRequestToPendingInteraction,
  type BoundPendingInteraction,
  type TrackedPendingInteraction,
} from "./interactions.js";
export {
  emitToast,
  formatUserError,
  type MareToastDetail,
} from "./errors.js";
