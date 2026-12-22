"""
Favorite Things Draft - draft math.

Carried over unchanged from last year's tested desktop app (favorite_things_draft.py).
Do not modify: the web app calls compute_draft() once and stores the result.

Rules:
- Everyone ranks every gift except their own.
- Each gift's score is the average of its rankings (lower = more desired).
- Draft order: whoever brought the most desired gift picks first,
  whoever brought the least desired gift picks last.
- Tiebreaker: most first-place votes, then random.
- In draft order, each person automatically gets their highest-ranked
  gift that is still available. If nothing they ranked is left
  (only possible for the last picker), they keep their own gift.
"""

import random
from collections import defaultdict


def compute_draft(participants):
    """
    participants: list of {"name": str, "gift_num": int, "rankings": [int]}
    Returns (gift_scores, first_votes, draft_order, allocations, gift_to_owner)
    """
    gift_to_owner = {p["gift_num"]: p["name"] for p in participants}

    gift_rankings = defaultdict(list)
    for p in participants:
        for rank, gift_num in enumerate(p["rankings"], start=1):
            gift_rankings[gift_num].append(rank)

    gift_scores = {g: sum(r) / len(r) for g, r in gift_rankings.items()}

    first_votes = defaultdict(int)
    for p in participants:
        first_votes[p["rankings"][0]] += 1

    def sort_key(p):
        g = p["gift_num"]
        return (gift_scores[g], -first_votes[g], random.random())

    draft_order = sorted(participants, key=sort_key)

    available = {p["gift_num"] for p in participants}
    allocations = []

    for p in draft_order:
        own = p["gift_num"]
        received = next((g for g in p["rankings"] if g in available), None)
        if received is None:
            received = own
        available.discard(received)
        allocations.append({
            "name": p["name"],
            "receives": received,
            "got_own": received == own,
        })

    return gift_scores, first_votes, draft_order, allocations, gift_to_owner


def format_results(gift_scores, first_votes, draft_order, allocations, gift_to_owner):
    """Build the plain-text results report."""
    line = "=" * 50 + "\n"
    out = line + "GIFT SCORES (lower = more desired)\n" + line

    for gift_num, score in sorted(gift_scores.items(), key=lambda x: x[1]):
        owner = gift_to_owner.get(gift_num, "Unknown")
        out += f"  Gift #{gift_num} ({owner}): {score:.2f} avg"
        out += f" | {first_votes[gift_num]} first-place vote(s)\n"

    out += "\n" + line
    out += "DRAFT ORDER\n"
    out += "  (Best gift picks first, worst picks last)\n"
    out += "  (Tiebreaker: most first-place votes, then random)\n"
    out += line

    for i, p in enumerate(draft_order, 1):
        g = p["gift_num"]
        out += f"  {i}. {p['name']}"
        out += f" (Gift #{g}: {gift_scores[g]:.2f} avg, {first_votes[g]} 1st)\n"

    out += "\n" + line + "FINAL ALLOCATIONS\n" + line

    for alloc in allocations:
        g = alloc["receives"]
        if alloc["got_own"]:
            out += f"  {alloc['name']} -> Gift #{g} (keeps their own gift)\n"
        else:
            out += f"  {alloc['name']} -> Gift #{g} (from {gift_to_owner.get(g, 'Unknown')})\n"

    out += "\n" + line
    return out
