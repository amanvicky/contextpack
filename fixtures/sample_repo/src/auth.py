import hashlib
from src.session import SessionStore, create_session_token
from src.config import AUTH_TIMEOUT_SECONDS, MAX_LOGIN_ATTEMPTS

store = SessionStore()

def hash_password(password, salt):
    return hashlib.pbkdf2_hmac("sha256", password.encode(), salt, 120000)

def login_user(username, password, db):
    """Authenticate a user and start a session. Raises on bad credentials."""
    user = db.find_user(username)
    if user is None:
        raise ValueError("unknown user")
    if user.failed_attempts >= MAX_LOGIN_ATTEMPTS:
        raise ValueError("account locked, too many failed login attempts")
    if hash_password(password, user.salt) != user.password_hash:
        user.failed_attempts += 1
        db.save(user)
        raise ValueError("wrong password")
    user.failed_attempts = 0
    db.save(user)
    token = create_session_token(username)
    store.put(token, username, ttl=AUTH_TIMEOUT_SECONDS)
    return token

def logout_user(token):
    store.delete(token)

def current_user(token, db):
    username = store.get(token)
    if username is None:
        return None
    return db.find_user(username)
