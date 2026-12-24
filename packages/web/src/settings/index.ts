export {
  DEFAULT_PREFERENCES,
  OPEN_COMMAND_PALETTE_EVENT,
  OPEN_SETTINGS_EVENT,
  PREFERENCES_STORAGE_KEY,
  TRANSCRIPT_WIDTH_PX,
  applyPreferencesToDocument,
  getPreferencesSnapshot,
  loadPreferences,
  resetUserPreferences,
  savePreferences,
  updateUserPreferences,
  useUserPreferences,
} from "./preferences.js";
export type {
  FontScalePreset,
  TranscriptViewMode,
  TranscriptWidthPreset,
  UserPreferences,
} from "./preferences.js";

export {
  getNotificationPermission,
  playAttentionTone,
  requestNotificationPermission,
  triggerAttentionCue,
} from "./notifications.js";

export {
  USER_CUSTOM_CSS_HREF,
  USER_CUSTOM_CSS_LINK_ID,
  USER_CUSTOM_CSS_LOADED_EVENT,
  fetchUserStyleStatus,
  formatShortConfigPath,
  initUserCustomCss,
  openUserStyleFolder,
  readActiveFonts,
  reloadUserCustomCss,
  resolveActivePrimaryFont,
} from "./userCustomCss.js";
export type { ActiveFonts } from "./userCustomCss.js";

export { SettingsDialog } from "./SettingsDialog.js";
export type { SettingsDialogProps } from "./SettingsDialog.js";
export {
  classifyNetworkPermission,
  extractNetworkAllowlistHosts,
  formatSettingsPermissionLabel,
  parseNetworkAllowlistInput,
  serializeNetworkAllowlist,
} from "./networkPermission.js";
export type {
  ClassifiedNetworkPermission,
  NetworkPermissionMode,
} from "./networkPermission.js";
