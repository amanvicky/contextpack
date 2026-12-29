# Old login flow kept for the migration script. Do not extend.
import hashlib
from src.config import MAX_LOGIN_ATTEMPTS

def legacy_login(username, password, db):
    user = db.find_user(username)
    if user is None or user.failed_attempts >= MAX_LOGIN_ATTEMPTS:
        return None
    digest = hashlib.sha256(password.encode()).hexdigest()
    if digest != user.legacy_hash:
        user.failed_attempts += 1
        db.save(user)
        return None
    return user
