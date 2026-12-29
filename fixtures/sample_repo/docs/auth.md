# Authentication

Login creates a session token that expires after AUTH_TIMEOUT_SECONDS.
Accounts lock after MAX_LOGIN_ATTEMPTS failed attempts. Session tokens are
opaque and stored server side in SessionStore.
