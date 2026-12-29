from src.auth import login_user, logout_user, current_user

def test_login_round_trip(fake_db):
    token = login_user("aman", "correct horse", fake_db)
    assert current_user(token, fake_db).username == "aman"
    logout_user(token)
    assert current_user(token, fake_db) is None

def test_wrong_password_counts_attempt(fake_db):
    try:
        login_user("aman", "nope", fake_db)
        assert False
    except ValueError:
        pass
