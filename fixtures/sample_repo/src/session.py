import secrets
import time

def create_session_token(username):
    """Opaque session token; never embed the username in the token itself."""
    return secrets.token_urlsafe(32)

class SessionStore:
    """In-memory session store with per-entry expiry."""

    def __init__(self):
        self.entries = {}

    def put(self, token, username, ttl):
        self.entries[token] = (username, time.time() + ttl)

    def get(self, token):
        entry = self.entries.get(token)
        if entry is None:
            return None
        username, expires_at = entry
        if time.time() > expires_at:
            del self.entries[token]
            return None
        return username

    def delete(self, token):
        self.entries.pop(token, None)
