const express = require('express');
const mongoose = require('mongoose');
const cors = require('cors');
const path = require('path');
require('dotenv').config();

const app = express();
app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

const PORT = process.env.PORT || 5000;
const MONGO_URI = process.env.MONGO_URI || 'mongodb://127.0.0.1:27017/ticketing_db';
const LOCK_DURATION_MS = 5 * 60 * 1000; // 5 minutes seat lock TTL

// ==========================================
// 1. MONGOOSE SCHEMAS
// ==========================================
const eventSchema = new mongoose.Schema({
  title: { type: String, required: true },
  date: { type: Date, required: true },
  venue: { type: String, required: true },
  price: { type: Number, required: true },
  totalSeats: { type: Number, required: true }
});

const seatSchema = new mongoose.Schema({
  eventId: { type: mongoose.Schema.Types.ObjectId, ref: 'Event', required: true },
  seatNumber: { type: String, required: true },
  status: { type: String, enum: ['available', 'locked', 'booked'], default: 'available' },
  lockedBy: { type: String, default: null },
  lockedAt: { type: Date, default: null }
});
seatSchema.index({ eventId: 1, seatNumber: 1 }, { unique: true });

const bookingSchema = new mongoose.Schema({
  eventId: { type: mongoose.Schema.Types.ObjectId, ref: 'Event', required: true },
  seatNumber: { type: String, required: true },
  userId: { type: String, required: true },
  amount: { type: Number, required: true },
  paymentStatus: { type: String, enum: ['paid', 'failed'], default: 'paid' },
  bookedAt: { type: Date, default: Date.now }
});

const Event = mongoose.model('Event', eventSchema);
const Seat = mongoose.model('Seat', seatSchema);
const Booking = mongoose.model('Booking', bookingSchema);

// ==========================================
// 2. HELPER: RELEASE EXPIRED SEAT LOCKS
// ==========================================
async function releaseExpiredLocks() {
  const expiryTime = new Date(Date.now() - LOCK_DURATION_MS);
  const result = await Seat.updateMany(
    { status: 'locked', lockedAt: { $lt: expiryTime } },
    { $set: { status: 'available', lockedBy: null, lockedAt: null } }
  );
  if (result.modifiedCount > 0) {
    console.log(`[Auto-Cleanup] Released ${result.modifiedCount} expired seat lock(s).`);
  }
}

setInterval(() => {
  releaseExpiredLocks().catch((err) => console.error('Cleanup error:', err.message));
}, 30000);

// ==========================================
// 3. SEED DEFAULT EVENT IF DB IS EMPTY
// ==========================================
async function seedDatabase() {
  const count = await Event.countDocuments();
  if (count === 0) {
    const sampleEvent = await Event.create({
      title: 'ABES TechFest 2026: Cloud & AI Summit',
      date: new Date('2026-12-28T10:00:00Z'),
      venue: 'Main Auditorium, Ghaziabad',
      price: 299,
      totalSeats: 24
    });

    const rows = ['A', 'B', 'C', 'D'];
    const seats = [];
    for (const row of rows) {
      for (let num = 1; num <= 6; num++) {
        seats.push({
          eventId: sampleEvent._id,
          seatNumber: `${row}${num}`,
          status: 'available'
        });
      }
    }
    await Seat.insertMany(seats);
    console.log('[Seed] Created sample event and 24 seats.');
  }
}

// ==========================================
// 4. API ROUTES
// ==========================================

// Get all events
app.get('/api/events', async (req, res) => {
  try {
    await releaseExpiredLocks();
    const events = await Event.find().sort({ date: 1 });
    res.json(events);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Get seats for an event
app.get('/api/events/:eventId/seats', async (req, res) => {
  try {
    await releaseExpiredLocks();
    const seats = await Seat.find({ eventId: req.params.eventId }).sort({ seatNumber: 1 });
    res.json(seats);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Atomically lock a seat (Concurrency-Safe)
app.post('/api/seats/lock', async (req, res) => {
  const { seatId, userId } = req.body;
  if (!seatId || !userId) {
    return res.status(400).json({ message: 'seatId and userId are required.' });
  }

  try {
    await releaseExpiredLocks();

    const lockedSeat = await Seat.findOneAndUpdate(
      { _id: seatId, status: 'available' },
      {
        $set: {
          status: 'locked',
          lockedBy: userId,
          lockedAt: new Date()
        }
      },
      { new: true }
    );

    if (!lockedSeat) {
      return res.status(409).json({
        message: 'Seat is already locked or booked by another user!'
      });
    }

    res.json({
      message: `Seat ${lockedSeat.seatNumber} locked for 5 minutes.`,
      seat: lockedSeat
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Unlock a seat manually (if user cancels selection)
app.post('/api/seats/unlock', async (req, res) => {
  const { seatId, userId } = req.body;
  try {
    const unlockedSeat = await Seat.findOneAndUpdate(
      { _id: seatId, status: 'locked', lockedBy: userId },
      { $set: { status: 'available', lockedBy: null, lockedAt: null } },
      { new: true }
    );
    if (!unlockedSeat) {
      return res.status(400).json({ message: 'Cannot unlock seat.' });
    }
    res.json({ message: `Seat ${unlockedSeat.seatNumber} released.`, seat: unlockedSeat });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Confirm booking (Atomic Check)
app.post('/api/bookings/confirm', async (req, res) => {
  const { seatId, userId } = req.body;
  if (!seatId || !userId) {
    return res.status(400).json({ message: 'seatId and userId are required.' });
  }

  try {
    await releaseExpiredLocks();

    const bookedSeat = await Seat.findOneAndUpdate(
      { _id: seatId, status: 'locked', lockedBy: userId },
      { $set: { status: 'booked', lockedAt: null } },
      { new: true }
    );

    if (!bookedSeat) {
      return res.status(409).json({
        message: 'Lock expired or seat is not locked by you. Please try again.'
      });
    }

    const event = await Event.findById(bookedSeat.eventId);
    const booking = await Booking.create({
      eventId: event._id,
      seatNumber: bookedSeat.seatNumber,
      userId,
      amount: event.price,
      paymentStatus: 'paid'
    });

    res.status(201).json({
      message: `Booking confirmed for seat ${bookedSeat.seatNumber}!`,
      booking
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Get booking history
app.get('/api/bookings', async (req, res) => {
  try {
    const bookings = await Booking.find().populate('eventId', 'title venue').sort({ bookedAt: -1 });
    res.json(bookings);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ==========================================
// 5. CONNECT DB & START SERVER
// ==========================================
mongoose
  .connect(MONGO_URI)
  .then(async () => {
    console.log(`MongoDB Connected: ${MONGO_URI}`);
    await seedDatabase();
    app.listen(PORT, () => {
      console.log(`Server running on http://localhost:${PORT}`);
    });
  })
  .catch((err) => {
    console.error('MongoDB Connection Error:', err.message);
    process.exit(1);
  });
