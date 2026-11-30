export { AppwriteModule } from './appwrite.module.js';
export {
  type ItemOf,
  type ListAllOptions,
  type PageFetcher,
  PageQuery,
  type PageQueryOptions,
  type PaginateOptions,
  listAll,
  paginate,
} from './common/pagination.js';
export {
  type PermissionOptions,
  ownerPermissions,
  publicReadPermissions,
  signedInReadPermissions,
  teamPermissions,
} from './common/permissions.js';
export {
  type RowCreateOptions,
  type RowData,
  type RowReadOptions,
  type RowWriteOptions,
  TableRepository,
} from './tables/table-repository.js';
export {
  type TransactionOptions,
  type TransactionScope,
  withTransaction,
} from './tables/transactions.js';
export {
  type DownloadOptions,
  type UploadOptions,
  type UploadedFileLike,
  cleanFileName,
  contentDisposition,
  downloadFile,
  uploadFile,
} from './storage/files.js';
export {
  type AppwriteAuthOptions,
  type AppwriteConnectionOptions,
  type AppwriteCsrfOptions,
  type AppwriteModuleAsyncOptions,
  type AppwriteModuleOptions,
  type AppwriteOptionsFactory,
  type ResolvedAppwriteOptions,
} from './core/appwrite.options.js';
export {
  type AppwriteServiceClass,
  DEFAULT_CONNECTION,
  getAppwriteAuthServiceToken,
  getAppwriteClientFactoryToken,
  getAppwriteClientToken,
  getAppwriteOptionsToken,
  getAppwriteServiceToken,
  getAppwriteSessionServiceToken,
  getAppwriteTableToken,
} from './core/appwrite.constants.js';
export {
  InjectAppwrite,
  InjectAppwriteAuth,
  InjectAppwriteClient,
  InjectAppwriteClientFactory,
  InjectAppwriteOptions,
  InjectAppwriteSessions,
  InjectTable,
} from './core/appwrite.decorators.js';

export {
  AppwriteSessionService,
  type EmailConfirmation,
  type OAuthStart,
  type PasskeyFinish,
  type PasskeyStart,
  type PasswordReset,
  type PasswordResetByCode,
  type PasswordSignIn,
  type RecoveryLink,
  type SignUp,
  type TokenSignIn,
  type VerificationLink,
} from './session/appwrite-session.service.js';
export type { LimitStoreFailure } from './session/rate-limit/limit-counts.js';
export type { LimitCounter, LimitResult, LimitStore } from './session/rate-limit/limit-store.js';
export { type AppwriteAuthFlow, type FlowOptions, bindAuthFlow } from './session/auth-flow.js';
export { AuthFlow } from './session/auth-flow.decorator.js';
export {
  type AppwriteCookieOptions,
  type ResponseLike,
  appendSetCookie,
  serializeCookie,
} from './http/cookies.js';

export { AppwriteClientFactory } from './client/appwrite-client.factory.js';
export { AppwriteAdmin } from './client/appwrite-admin.decorator.js';
export { isCrossOriginRequest } from './http/cross-origin.js';
export {
  type AppwriteCallInfo,
  type AppwriteInstrumentation,
  type AppwriteRetryOptions,
  isRetryableError,
} from './client/resilience.js';
export {
  AppwriteEventDispatcher,
  AppwriteEventsModule,
  OnAppwriteEvent,
} from './webhooks/appwrite-events.js';
export {
  AppwriteWebhook,
  type AppwriteWebhookEvent,
  AppwriteWebhookGuard,
  WebhookEvent,
  signAppwriteWebhook,
} from './webhooks/appwrite-webhook.guard.js';
export {
  type AppwriteCredentials,
  type CredentialSource,
  type RequestHeaders,
  type RequestLike,
  extractCredentials,
  findCredentials,
  readCookie,
} from './http/request-credentials.js';

export {
  type AppwriteAuthContext,
  AppwriteAuthService,
  createAuthContext,
} from './auth/appwrite-auth.service.js';
export { AppwriteAuthGuard } from './auth/appwrite-auth.guard.js';
export {
  AllowPendingMfa,
  DenyAnonymous,
  OptionalAuth,
  Public,
  RequireLabels,
  RequireRecentSignIn,
  RequireTeam,
  RequireTeamFromParam,
  RequireVerifiedEmail,
  type TeamParamRequirement,
  type TeamRequirement,
} from './auth/access.decorators.js';
export { APPWRITE_AUTH_CONTEXT, getAppwriteAuthContext } from './auth/auth-context.js';
export {
  AppwriteAuth,
  AppwriteSession,
  CurrentUser,
  UserRow,
  UserTable,
} from './auth/param.decorators.js';

export { AppwriteExceptionFilter } from './errors/appwrite-exception.filter.js';
export {
  APPWRITE_SERVER_SETUP_ERROR_TYPES,
  type AppwriteExceptionLike,
  type ToHttpExceptionOptions,
  isAppwriteException,
  toHttpException,
} from './errors/appwrite-exception.utils.js';
