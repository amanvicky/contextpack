def search_products(products, query):
    query = query.lower()
    return [p for p in products if query in p.name.lower()]

def rank_products(products):
    return sorted(products, key=lambda p: -p.rating)
