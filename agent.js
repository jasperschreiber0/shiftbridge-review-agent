/**
 * ShiftBridge — Review Agent
 *
 * Runs every hour.
 * Finds completed bookings 1–2 hours old with no review yet.
 * Sends review prompt emails to both clinician and employer.
 */

require('dotenv').config();
const cron = require('node-cron');
const fetch = require('node-fetch');

const SB_URL = process.env.SB_URL || 'https://mcsevyospgyyfbqsjwot.supabase.co';
const SB_SERVICE_KEY = process.env.SB_SERVICE_KEY;
const RESEND_API_KEY = process.env.RESEND_API_KEY;
const FROM = 'ShiftBridge <noreply@shiftbridge.com.au>';
const SITE = 'https://shiftbridge.com.au';

if (!SB_SERVICE_KEY) throw new Error('SB_SERVICE_KEY required');
if (!RESEND_API_KEY) throw new Error('RESEND_API_KEY required');

// ─── Supabase REST helpers ────────────────────────────────────────────────────

async function sbGet(path) {
  const res = await fetch(SB_URL + '/rest/v1/' + path, {
    headers: {
      'apikey': SB_SERVICE_KEY,
      'Authorization': 'Bearer ' + SB_SERVICE_KEY,
      'Content-Type': 'application/json'
    }
  });
  if (!res.ok) {
    const err = await res.text();
    throw new Error('GET ' + path + ' -> ' + res.status + ': ' + err.slice(0, 200));
  }
  return res.json();
}

// ─── Email sender (direct Resend — mirrors send-email Edge Function templates) ─

function makeReviewHtml(recipientName, practiceOrClinicianName, bookingId) {
  const reviewUrl = SITE + '/review/' + bookingId;
  const subject = 'How was your shift at ' + practiceOrClinicianName + '?';
  const body = '<p>Hi ' + recipientName + ',</p>' +
    '<p>Your shift at <strong>' + practiceOrClinicianName + '</strong> is complete — thank you for being part of ShiftBridge.</p>' +
    '<p>Please take 30 seconds to leave a review. Your feedback helps maintain quality on the platform.</p>' +
    '<a href="' + reviewUrl + '" style="display:inline-block;background:#4f46e5;color:#fff;padding:12px 24px;border-radius:6px;text-decoration:none;font-weight:600">Leave a Review</a>' +
    '<p style="margin-top:24px;font-size:14px;color:#666">Review link: ' + reviewUrl + '</p>' +
    '<p>The ShiftBridge Team</p>';

  const html = '<!DOCTYPE html><html><head><meta charset="utf-8"><style>' +
    'body{font-family:-apple-system,sans-serif;background:#f5f5f5;margin:0;padding:0}' +
    '.wrap{max-width:600px;margin:40px auto;background:#fff;border-radius:8px;overflow:hidden}' +
    '.header{background:#1a1a2e;padding:24px 32px}.header h1{color:#fff;margin:0;font-size:20px}' +
    '.body{padding:32px;color:#333;line-height:1.6}' +
    '.footer{padding:16px 32px;background:#f5f5f5;color:#888;font-size:12px;text-align:center}' +
    '</style></head><body><div class="wrap">' +
    '<div class="header"><h1>ShiftBridge</h1></div>' +
    '<div class="body">' + body + '</div>' +
    '<div class="footer">ShiftBridge &mdash; Australian Allied Health Staffing &mdash; shiftbridge.com.au</div>' +
    '</div></body></html>';

  return { subject, html };
}

async function sendEmail(to, subject, html) {
  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Authorization': 'Bearer ' + RESEND_API_KEY
    },
    body: JSON.stringify({ from: FROM, to: [to], subject, html })
  });
  const data = await res.json();
  if (!res.ok) throw new Error('Resend: ' + JSON.stringify(data).slice(0, 200));
  return data.id;
}

// ─── Main cycle ───────────────────────────────────────────────────────────────

async function runReviewCycle() {
  console.log('[review] Cycle starting —', new Date().toISOString());

  try {
    const now = new Date();
    const oneHourAgo = new Date(now - 60 * 60 * 1000).toISOString();
    const twoHoursAgo = new Date(now - 2 * 60 * 60 * 1000).toISOString();

    // Get completed bookings from 1–2 hours ago
    const bookings = await sbGet(
      'bookings?status=eq.completed' +
      '&completed_at=gte.' + twoHoursAgo +
      '&completed_at=lte.' + oneHourAgo +
      '&select=id,shift_id,clinician_id,completed_at'
    );

    console.log('[review] Completed bookings in window:', bookings.length);

    if (!bookings.length) {
      console.log('[review] Cycle complete — nothing to do');
      return;
    }

    // Get booking IDs that already have reviews
    const bookingIds = bookings.map(b => b.id);
    const existingReviews = await sbGet(
      'reviews?booking_id=in.(' + bookingIds.join(',') + ')&select=booking_id'
    );
    const reviewedIds = new Set(existingReviews.map(r => r.booking_id));

    const pending = bookings.filter(b => !reviewedIds.has(b.id));
    console.log('[review] Pending review prompts:', pending.length, '(', bookings.length - pending.length, 'already reviewed)');

    let sent = 0;

    for (const booking of pending) {
      try {
        // Fetch shift
        const shifts = await sbGet('shifts?id=eq.' + booking.shift_id + '&select=id,discipline,date,employer_id,location,state');
        if (!shifts.length) { console.warn('[review] Shift not found for booking', booking.id); continue; }
        const shift = shifts[0];

        // Fetch clinician
        const clinicians = await sbGet('clinicians?id=eq.' + booking.clinician_id + '&select=id,name,email');
        if (!clinicians.length) { console.warn('[review] Clinician not found for booking', booking.id); continue; }
        const clinician = clinicians[0];

        // Fetch employer
        const employers = await sbGet('employers?id=eq.' + shift.employer_id + '&select=id,name,email,practice_name');
        if (!employers.length) { console.warn('[review] Employer not found for booking', booking.id); continue; }
        const employer = employers[0];

        const practiceLabel = employer.practice_name || employer.name;
        const reviewUrl = SITE + '/review/' + booking.id;

        // Send to clinician — reviewing the practice
        if (clinician.email) {
          const { subject, html } = makeReviewHtml(clinician.name, practiceLabel, booking.id);
          try {
            const id = await sendEmail(clinician.email, subject, html);
            console.log('[review] Clinician prompt sent:', clinician.email, '| booking:', booking.id, '| Resend:', id);
            sent++;
          } catch (err) {
            console.error('[review] Clinician email failed:', clinician.email, err.message);
          }
        }

        // Small delay between sends
        await new Promise(r => setTimeout(r, 300));

        // Send to employer — reviewing the clinician
        if (employer.email) {
          const { subject, html } = makeReviewHtml(
            employer.name,
            clinician.name + ' (' + shift.discipline + ')',
            booking.id
          );
          try {
            const id = await sendEmail(employer.email, subject, html);
            console.log('[review] Employer prompt sent:', employer.email, '| booking:', booking.id, '| Resend:', id);
            sent++;
          } catch (err) {
            console.error('[review] Employer email failed:', employer.email, err.message);
          }
        }

        await new Promise(r => setTimeout(r, 300));

      } catch (err) {
        console.error('[review] Error processing booking', booking.id, ':', err.message);
      }
    }

    console.log('[review] Cycle complete — prompts sent:', sent);

  } catch (err) {
    console.error('[review] Cycle error:', err.message);
  }
}

// ─── Scheduler ────────────────────────────────────────────────────────────────

console.log('[review] ShiftBridge Review Agent starting...');
console.log('[review] Poll interval: every hour');

runReviewCycle();
cron.schedule('0 * * * *', runReviewCycle);
