const express  = require('express');
const bcrypt   = require('bcryptjs');
const supabase = require('../config/db');
const { requireAuth } = require('../middleware/auth');
const router   = express.Router();

// ── Reward catalogue ────────────────────────────────────────
const REWARDS = [
  { id: 'sticker_pack', name: 'FIRTA Sticker Pack',  desc: 'Limited edition helper kit.',   points: 250,  type: 'Merch',    popular: true,  instant: false },
  { id: 'tote_bag',     name: 'FIRTA Tote Bag',      desc: 'Durable eco-canvas tote.',     points: 800,  type: 'Merch',    popular: false, instant: false },
  { id: 'cashback_500', name: 'NPR 500 Cashback',    desc: 'Direct wallet transfer.',       points: 1500, type: 'Cashback', popular: false, instant: true  },
  { id: 'pro_1year',    name: 'FIRTA Pro (1 Year)',   desc: 'Advanced item tracking.',       points: 3000, type: 'Premium',  popular: false, instant: true  },
];

// ── Rank calculator ─────────────────────────────────────────
function getRank(points) {
  if (points >= 2000) return 'Diamond';
  if (points >= 1000) return 'Gold';
  if (points >= 400)  return 'Silver';
  return 'Bronze';
}

// ── Helper: award points ────────────────────────────────────
async function awardPoints(finderId, action, points, description, itemTagId = null) {
  // Insert ledger entry
  await supabase.from('points_ledger').insert({
    finder_id:   finderId,
    action,
    points,
    description,
    item_tag_id: itemTagId,
  });

  // Get current total
  const { data: fa } = await supabase
    .from('finder_accounts').select('total_points, items_returned').eq('id', finderId).limit(1);
  if (!fa || !fa[0]) return;

  const newTotal = (fa[0].total_points || 0) + points;
  const newRank  = getRank(newTotal);

  const updates = { total_points: newTotal, rank: newRank };
  if (action === 'return_confirmed') updates.items_returned = (fa[0].items_returned || 0) + 1;

  await supabase.from('finder_accounts').update(updates).eq('id', finderId);
  return newTotal;
}

// ── GET /rewards ─────────────────────────────────────────────
router.get('/rewards', requireAuth, async (req, res) => {
  try {
    // Get finder account linked to this user's email
    const { data: users } = await supabase
      .from('users').select('email, full_name').eq('id', req.session.userId).limit(1);
    const userEmail = users && users[0] ? users[0].email : null;

    const { data: finders } = await supabase
      .from('finder_accounts').select('*').eq('email', userEmail).limit(1);
    const finder = finders && finders[0] ? finders[0] : null;

    let ledger = [];
    let claims = [];
    if (finder) {
      const { data: l } = await supabase
        .from('points_ledger').select('*').eq('finder_id', finder.id)
        .order('created_at', { ascending: false }).limit(10);
      ledger = l || [];

      const { data: c } = await supabase
        .from('reward_claims').select('*').eq('finder_id', finder.id)
        .order('claimed_at', { ascending: false }).limit(5);
      claims = c || [];
    }

    // Next reward threshold
    const currentPoints = finder ? finder.total_points : 0;
    const nextReward = REWARDS.find(r => r.points > currentPoints) || REWARDS[REWARDS.length - 1];
    const pointsUntilNext = Math.max(0, nextReward.points - currentPoints);
    const progressPct = Math.min(100, Math.round((currentPoints / nextReward.points) * 100));

    // Badge tiers
    const rank = finder ? finder.rank : 'Bronze';
    const rankOrder = ['Bronze', 'Silver', 'Gold', 'Diamond'];
    const rankIdx   = rankOrder.indexOf(rank);

    // Top 5% check (simplified)
    const { data: allFinders } = await supabase
      .from('finder_accounts').select('total_points').order('total_points', { ascending: false });
    const total = allFinders ? allFinders.length : 1;
    const myRank = allFinders ? allFinders.findIndex(f => f.total_points <= currentPoints) + 1 : 1;
    const topPct = Math.round((myRank / total) * 100);

    res.render('rewards', {
      finder,
      ledger,
      claims,
      rewards:       REWARDS,
      nextReward,
      pointsUntilNext,
      progressPct,
      rankOrder,
      rankIdx,
      topPct,
      user: { name: req.session.userName, plan: req.session.userPlan },
    });
  } catch (err) {
    console.error('Rewards error:', err.message);
    res.redirect('/dashboard');
  }
});

// ── POST /rewards/claim ──────────────────────────────────────
router.post('/rewards/claim', requireAuth, async (req, res) => {
  const { rewardId } = req.body;
  const reward = REWARDS.find(r => r.id === rewardId);
  if (!reward) return res.json({ ok: false, error: 'Invalid reward' });

  try {
    const { data: users } = await supabase
      .from('users').select('email').eq('id', req.session.userId).limit(1);
    const { data: finders } = await supabase
      .from('finder_accounts').select('*').eq('email', users[0].email).limit(1);
    const finder = finders && finders[0];

    if (!finder) return res.json({ ok: false, error: 'No finder account found' });
    if (finder.total_points < reward.points) return res.json({ ok: false, error: 'Not enough points' });

    // Deduct points
    await awardPoints(finder.id, 'reward_claimed', -reward.points, `Claimed: ${reward.name}`);

    // Record claim
    await supabase.from('reward_claims').insert({
      finder_id:    finder.id,
      reward_id:    reward.id,
      reward_name:  reward.name,
      points_spent: reward.points,
      status:       'pending',
    });

    // Update rewards_claimed count
    await supabase.from('finder_accounts')
      .update({ rewards_claimed: (finder.rewards_claimed || 0) + 1 })
      .eq('id', finder.id);

    res.json({ ok: true, message: `${reward.name} claimed! We'll contact you within 3 business days.` });
  } catch (err) {
    console.error('Claim error:', err.message);
    res.json({ ok: false, error: err.message });
  }
});

// ── POST /rewards/confirm-return (owner confirms return) ─────
router.post('/rewards/confirm-return', requireAuth, async (req, res) => {
  const { messageId, finderEmail } = req.body;

  if (!messageId) return res.json({ ok: false, error: 'Missing message ID' });

  try {
    // 1. Check message exists and belongs to owner's item
    const { data: msgs, error: msgErr } = await supabase
      .from('messages')
      .select('id, return_confirmed, finder_email, finder_name, item_id')
      .eq('id', messageId)
      .limit(1);

    if (msgErr) throw msgErr;
    if (!msgs || msgs.length === 0) return res.json({ ok: false, error: 'Message not found' });

    const msg = msgs[0];
    if (msg.return_confirmed) return res.json({ ok: true, pointsAwarded: false, msg: 'Already confirmed' });

    // 2. Mark message as return confirmed
    const { error: updateErr } = await supabase
      .from('messages')
      .update({ return_confirmed: true })
      .eq('id', messageId);
    if (updateErr) throw updateErr;

    // 3. Use finder_email from message record OR from request body
    const emailToUse = msg.finder_email || finderEmail || null;
    if (!emailToUse) {
      return res.json({ ok: true, pointsAwarded: false, msg: 'No finder email on record' });
    }

    // 4. Look up finder account
    const { data: finders } = await supabase
      .from('finder_accounts')
      .select('*')
      .eq('email', emailToUse.toLowerCase().trim())
      .limit(1);

    const finder = finders && finders[0];
    if (!finder) {
      return res.json({ ok: true, pointsAwarded: false, msg: 'Finder has no rewards account yet' });
    }

    // 5. Award 100 points for confirmed return
    const isFirstReturn = (finder.items_returned || 0) === 0;
    await awardPoints(finder.id, 'return_confirmed', 100,
      'Owner confirmed item returned! 🎉', null);

    // 6. First return bonus
    if (isFirstReturn) {
      await awardPoints(finder.id, 'first_return_bonus', 50,
        '🎉 First return bonus!', null);
    }

    return res.json({ ok: true, pointsAwarded: true, bonus: isFirstReturn });

  } catch (err) {
    console.error('Confirm return error:', err.message);
    return res.json({ ok: false, error: err.message });
  }
});

// ── Export helpers for use in finder route ───────────────────
module.exports = { router, awardPoints, getRank };
