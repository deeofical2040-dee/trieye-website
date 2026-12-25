// Trieye Studio - Supabase Adapter & Data Access Layer
// =======================================================
// Configured to match the exact live Supabase relational schema:
// - customers: id (uuid/int), name, phone, email, notes, created_at
// - vehicles: id, customer_id, vehicle_type, reg_number, created_at
// - services: id, name, description, duration_minutes, base_price, active, created_at
// - bays: id, name, bay_type, status, created_at
// - slots: id, slot_time, status, created_at
// - bookings: id, customer_id, vehicle_id, service_id, bay_id, slot_id, booking_date, status, total_amount, source, created_at
// - payments: id, booking_id, amount, method, status, created_at
// - profiles: id, role, created_at

const TrieyeDB = {
  // Check if Supabase client is ready
  isSupabaseReady: function() {
    return typeof window.getTrieyeSupabase === 'function' && window.getTrieyeSupabase() !== null;
  },

  // Helper for verbose diagnostic logging
  logError(table, operation, error) {
    if (!error) return;
    console.error(
      `🚨 [Supabase Error] Table: "${table}" | Operation: "${operation}"\n` +
      `   Code: ${error.code || 'N/A'}\n` +
      `   Message: ${error.message || JSON.stringify(error)}\n` +
      `   Hint: ${error.hint || 'Check table RLS / role privileges'}\n` +
      `   Details: ${error.details || 'None'}`
    );
  },

  // Status and source normalization
  normalizeStatus(status) {
    if (!status) return 'CONFIRMED';
    let s = String(status).toUpperCase().trim();
    if (s === 'IN_PROGRESS') return 'IN PROGRESS';
    if (s === 'QUALITY_CHECK') return 'QUALITY CHECK';
    if (s === 'CANCELED' || s === 'CANCEL') return 'CANCELLED';
    if (s === 'PENDING_CONFIRMATION') return 'PENDING';
    if (s === 'DONE' || s === 'FINISHED') return 'COMPLETED';
    return s;
  },

  normalizeSource(source) {
    if (!source) return 'WALK-IN';
    let s = String(source).toUpperCase().trim();
    if (s === 'WALKIN' || s === 'WALK IN' || s === 'WALK_IN' || s === 'OFFLINE' || s === 'OFFLINE / WALK-IN' || s === 'OFFLINE/WALK-IN') return 'WALK-IN';
    if (s === 'ONLINE') return 'ONLINE';
    return s;
  },

  isQueueActive(status) {
    const s = this.normalizeStatus(status);
    return s !== 'COMPLETED' && s !== 'CANCELLED';
  },

  getLocalDateIso(d = new Date()) {
    if (!d) d = new Date();
    if (typeof d === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(d.trim())) return d.trim();
    const dateObj = typeof d === 'string' ? new Date(d) : d;
    if (isNaN(dateObj.getTime())) return String(d).trim().slice(0, 10);
    const y = dateObj.getFullYear();
    const m = String(dateObj.getMonth() + 1).padStart(2, '0');
    const day = String(dateObj.getDate()).padStart(2, '0');
    return `${y}-${m}-${day}`;
  },

  // Authoritative Calculation & Billing Metrics Presentation
  // Used across Dashboard, WhatsApp bill, Print/PDF, and Customer Invoice view
  calculateBillMetrics(invOrBooking) {
    if (!invOrBooking) {
      return {
        serviceName: 'Detailing Service',
        serviceDescription: '',
        originalBillAmount: 0,
        discountAmount: 0,
        discountReason: '',
        finalBillAmount: 0,
        amountCollected: 0,
        balanceDue: 0,
        paymentStatus: 'UNPAID',
        paymentMethod: 'CASH',
        isPaid: false,
        isPartial: false,
        isUnpaid: true
      };
    }

    const items = invOrBooking.invoice_items || invOrBooking.items || [];
    let itemsSubtotal = 0;
    if (Array.isArray(items) && items.length > 0) {
      itemsSubtotal = items.reduce((sum, item) => sum + (Number(item.total_price !== undefined ? item.total_price : (item.unit_price * (item.quantity || 1))) || 0), 0);
    }

    // 1. Authoritative Authorized Reduction / Less Amount (Discount, waiver, or authorized price adjustment)
    let authorizedAdjustment = 0;
    const recordedDiscountReason = invOrBooking.discount_reason || (invOrBooking.totals && (invOrBooking.totals.discount_reason || invOrBooking.totals.discountReason)) || invOrBooking.discountReason || '';

    if (invOrBooking.discount !== undefined && invOrBooking.discount !== null) {
      authorizedAdjustment = Number(invOrBooking.discount || 0);
    } else if (invOrBooking.totals && invOrBooking.totals.discount !== undefined) {
      authorizedAdjustment = Number(invOrBooking.totals.discount || 0);
    } else if (invOrBooking.discount_amount !== undefined && invOrBooking.discount_amount !== null) {
      authorizedAdjustment = Number(invOrBooking.discount_amount || 0);
    } else if (invOrBooking.adjustment !== undefined && invOrBooking.adjustment !== null) {
      authorizedAdjustment = Number(invOrBooking.adjustment || 0);
    }

    // 2. Authoritative Service Price / Subtotal and Final Bill Amount
    // Formula: Final Bill Amount = Service Price - Less Amount (Authorized Adjustment)
    let originalBillAmount = Number(
      invOrBooking.service_price !== undefined && invOrBooking.service_price !== null ? invOrBooking.service_price : (
        invOrBooking.servicePrice !== undefined && invOrBooking.servicePrice !== null ? invOrBooking.servicePrice : (
          invOrBooking.subtotal !== undefined && invOrBooking.subtotal !== null ? invOrBooking.subtotal : (
            invOrBooking.total_bill_amount !== undefined && invOrBooking.total_bill_amount !== null ? invOrBooking.total_bill_amount : (
              invOrBooking.original_bill_amount !== undefined && invOrBooking.original_bill_amount !== null ? invOrBooking.original_bill_amount : (
                invOrBooking.original_service_price !== undefined && invOrBooking.original_service_price !== null ? invOrBooking.original_service_price : (
                  invOrBooking.original_price || invOrBooking.originalPrice || (invOrBooking.services && invOrBooking.services.base_price ? invOrBooking.services.base_price : 0)
                )
              )
            )
          )
        )
      )
    );
    let finalBillAmount = 0;

    const hasExplicitSubtotal = originalBillAmount > 0;
    if (hasExplicitSubtotal) {
      finalBillAmount = Math.max(0, originalBillAmount - authorizedAdjustment);
    } else if (itemsSubtotal > 0) {
      originalBillAmount = itemsSubtotal;
      finalBillAmount = Math.max(0, originalBillAmount - authorizedAdjustment);
    } else if (invOrBooking.final_bill_amount !== undefined && invOrBooking.final_bill_amount !== null && Number(invOrBooking.final_bill_amount) > 0) {
      finalBillAmount = Number(invOrBooking.final_bill_amount);
      originalBillAmount = finalBillAmount + authorizedAdjustment;
    } else if (invOrBooking.grand_total !== undefined && invOrBooking.grand_total !== null && Number(invOrBooking.grand_total) > 0) {
      finalBillAmount = Number(invOrBooking.grand_total);
      originalBillAmount = finalBillAmount + authorizedAdjustment;
    } else if (invOrBooking.total_amount !== undefined && invOrBooking.total_amount !== null && Number(invOrBooking.total_amount) > 0) {
      // In online bookings or base job records, total_amount represents the booking service price
      originalBillAmount = Number(invOrBooking.total_amount);
      finalBillAmount = Math.max(0, originalBillAmount - authorizedAdjustment);
    } else if (invOrBooking.price !== undefined && invOrBooking.price !== null) {
      originalBillAmount = Number(invOrBooking.price);
      finalBillAmount = Math.max(0, originalBillAmount - authorizedAdjustment);
    }

    // Always strictly enforce the formula: Final Bill Amount = Service Price - Less Amount
    if (originalBillAmount > 0) {
      finalBillAmount = Math.max(0, originalBillAmount - authorizedAdjustment);
    }

    // 3. GST / Tax & Round Off Calculation (Preserves historical invoices without round_off/tax_amount)
    const round2 = (n) => Math.round((Number(n || 0) + Number.EPSILON) * 100) / 100;
    const explicitApplyGst = invOrBooking.apply_gst !== undefined
      ? Boolean(invOrBooking.apply_gst)
      : (invOrBooking.totals && invOrBooking.totals.apply_gst !== undefined ? Boolean(invOrBooking.totals.apply_gst) : undefined);

    let gstRate = Number(
      invOrBooking.gst_rate !== undefined && invOrBooking.gst_rate !== null
        ? invOrBooking.gst_rate
        : (invOrBooking.totals && invOrBooking.totals.gst_rate !== undefined ? invOrBooking.totals.gst_rate : 0)
    );
    const gstMode = String(
      invOrBooking.gst_mode || (invOrBooking.totals && invOrBooking.totals.gst_mode) || 'EXCLUSIVE'
    ).toUpperCase();
    let gstAmount = Number(
      invOrBooking.tax_amount !== undefined && invOrBooking.tax_amount !== null
        ? invOrBooking.tax_amount
        : (invOrBooking.gst_amount !== undefined && invOrBooking.gst_amount !== null
            ? invOrBooking.gst_amount
            : (invOrBooking.totals && invOrBooking.totals.gst_amount !== undefined ? invOrBooking.totals.gst_amount : 0))
    );
    if (isNaN(gstAmount) || gstAmount < 0) gstAmount = 0;

    if (explicitApplyGst === false) {
      gstRate = 0;
      gstAmount = 0;
    }

    let taxableAmount = round2(finalBillAmount);
    let preRoundTotal = taxableAmount;

    if (gstAmount > 0) {
      if (gstMode === 'INCLUSIVE') {
        preRoundTotal = round2(finalBillAmount);
        taxableAmount = round2(Math.max(0, preRoundTotal - gstAmount));
      } else {
        taxableAmount = round2(finalBillAmount);
        preRoundTotal = round2(taxableAmount + gstAmount);
      }
    } else if (gstRate > 0 && finalBillAmount > 0 && explicitApplyGst !== false) {
      if (gstMode === 'INCLUSIVE') {
        preRoundTotal = round2(finalBillAmount);
        taxableAmount = round2(preRoundTotal / (1 + gstRate / 100));
        gstAmount = round2(preRoundTotal - taxableAmount);
      } else {
        taxableAmount = round2(finalBillAmount);
        gstAmount = round2((taxableAmount * gstRate) / 100);
        preRoundTotal = round2(taxableAmount + gstAmount);
      }
    }

    const sgstAmount = round2(invOrBooking.sgst_amount !== undefined ? invOrBooking.sgst_amount : (gstAmount / 2));
    const cgstAmount = round2(invOrBooking.cgst_amount !== undefined ? invOrBooking.cgst_amount : (gstAmount - sgstAmount));

    const hasExplicitRoundOff = (invOrBooking.round_off !== undefined && invOrBooking.round_off !== null) ||
                                (invOrBooking.totals && invOrBooking.totals.round_off !== undefined && invOrBooking.totals.round_off !== null);
    const roundOff = hasExplicitRoundOff
      ? round2(invOrBooking.round_off !== undefined && invOrBooking.round_off !== null ? invOrBooking.round_off : invOrBooking.totals.round_off)
      : 0;

    finalBillAmount = hasExplicitRoundOff ? round2(preRoundTotal + roundOff) : preRoundTotal;
    const applyGst = explicitApplyGst !== undefined ? explicitApplyGst : (gstAmount > 0 || gstRate > 0);

    // 4. Authoritative Amount Collected (sum all valid payment transactions without double counting)
    let pays = (invOrBooking.bookings && invOrBooking.bookings.payments) ? invOrBooking.bookings.payments : (invOrBooking.payments || []);
    if (pays && !Array.isArray(pays) && typeof pays === 'object') {
      pays = [pays];
    }
    let amountCollected = 0;
    let paymentMethods = [];

    if (Array.isArray(pays) && pays.length > 0) {
      amountCollected = pays.reduce((sum, p) => {
        const pStatus = String(p.status || 'COMPLETED').toUpperCase();
        if (['VOID', 'REFUNDED', 'FAILED', 'CANCELLED'].includes(pStatus)) return sum;
        if (p.method) paymentMethods.push(String(p.method).toUpperCase());
        return sum + (Number(p.amount) || 0);
      }, 0);
    } else if (invOrBooking.amount_collected !== undefined && invOrBooking.amount_collected !== null) {
      amountCollected = Number(invOrBooking.amount_collected || 0);
    } else if (invOrBooking.amount_paid !== undefined && invOrBooking.amount_paid !== null) {
      amountCollected = Number(invOrBooking.amount_paid || 0);
    } else if (invOrBooking.paid_amount !== undefined && invOrBooking.paid_amount !== null) {
      amountCollected = Number(invOrBooking.paid_amount || 0);
    } else if (invOrBooking.balance_due !== undefined && invOrBooking.balance_due !== null) {
      amountCollected = Math.max(0, finalBillAmount - Number(invOrBooking.balance_due || 0));
    } else if ((invOrBooking.payStatus || invOrBooking.payment_status || '').toUpperCase() === 'PAID') {
      amountCollected = finalBillAmount;
    } else {
      amountCollected = 0;
    }

    // 5. Historical Data Migration & Disambiguation for "Less Amount":
    // If a legacy record had a field named `less_amount` and no explicit `balance_due`:
    // - If less_amount equals (finalBillAmount - amountCollected), it was historically logged as the unpaid balance!
    // - We preserve it as Balance Due and do not silently reinterpret it as a discount.
    if (invOrBooking.balance_due === undefined && invOrBooking.less_amount !== undefined && invOrBooking.less_amount !== null) {
      const legacyLess = Number(invOrBooking.less_amount || 0);
      if (legacyLess > 0 && Math.abs(legacyLess - (finalBillAmount - amountCollected)) < 0.01) {
        // Was used as balance due
        amountCollected = Math.max(0, finalBillAmount - legacyLess);
      } else if (legacyLess > 0 && authorizedAdjustment === 0 && (originalBillAmount - legacyLess === finalBillAmount)) {
        // Was used as authorized adjustment
        authorizedAdjustment = legacyLess;
      }
    }

    if (finalBillAmount <= 0 && amountCollected > 0) {
      finalBillAmount = amountCollected;
      if (originalBillAmount <= 0) originalBillAmount = finalBillAmount + authorizedAdjustment;
    }

    // 6. Balance Due = max(0, Final Bill Amount - Valid Payments Collected)
    const balanceDue = Math.max(0, finalBillAmount - amountCollected);

    // 7. Authoritative Payment Status (Show PAID only when full final bill is collected)
    const rawStatus = String(invOrBooking.status || invOrBooking.payment_status || invOrBooking.payStatus || '').toUpperCase();
    let paymentStatus = 'UNPAID';

    if (rawStatus === 'REFUNDED' || rawStatus === 'VOID') {
      paymentStatus = rawStatus;
    } else if (finalBillAmount > 0 && amountCollected >= finalBillAmount && balanceDue === 0) {
      paymentStatus = 'PAID';
    } else if (finalBillAmount === 0 && amountCollected === 0 && (authorizedAdjustment > 0 || rawStatus === 'PAID')) {
      paymentStatus = 'PAID';
    } else if (amountCollected > 0 && balanceDue > 0) {
      paymentStatus = 'PARTIAL';
    } else {
      paymentStatus = 'UNPAID';
    }

    // 8. Payment Method
    const payRecord = Array.isArray(pays) ? (pays[0] || {}) : (pays || {});
    let rawMethod = paymentMethods.length > 0 
      ? Array.from(new Set(paymentMethods)).join(', ')
      : (payRecord.method || invOrBooking.payMethod || invOrBooking.payment_method || 'CASH');

    const serviceName = invOrBooking.service || invOrBooking.service_name || (items[0] && items[0].service_name) || 'Detailing Service';
    const serviceDescription = invOrBooking.service_description || (items[0] && items[0].service_description) || '';

    return {
      serviceName,
      serviceDescription,
      servicePrice: originalBillAmount,
      service_price: originalBillAmount,
      originalBillAmount,
      originalServicePrice: originalBillAmount,
      lessAmount: authorizedAdjustment,
      discountAmount: authorizedAdjustment,
      discountReason: recordedDiscountReason,
      taxableAmount,
      taxable_amount: taxableAmount,
      basicPrice: taxableAmount,
      basic_price: taxableAmount,
      applyGst,
      apply_gst: applyGst,
      gstRate,
      gst_rate: gstRate,
      gstMode,
      gst_mode: gstMode,
      gstAmount,
      gst_amount: gstAmount,
      taxAmount: gstAmount,
      tax_amount: gstAmount,
      cgstAmount,
      cgst_amount: cgstAmount,
      sgstAmount,
      sgst_amount: sgstAmount,
      preRoundTotal,
      pre_round_total: preRoundTotal,
      roundOff,
      round_off: roundOff,
      finalBillAmount,
      amountCollected,
      balanceDue,
      paymentStatus,
      paymentMethod: rawMethod,
      isPaid: paymentStatus === 'PAID',
      isFullyPaid: paymentStatus === 'PAID',
      isPartial: paymentStatus === 'PARTIAL',
      isUnpaid: paymentStatus === 'UNPAID',
      isRefunded: paymentStatus === 'REFUNDED',
      isVoid: paymentStatus === 'VOID'
    };
  },

  calculateFinancialMetrics(invOrBooking) {
    return this.calculateBillMetrics(invOrBooking);
  },

  formatPaymentMethod(m) {
    if (!m) return 'Cash';
    const u = String(m).toUpperCase();
    if (u === 'UPI') return 'UPI / QR';
    if (u === 'CARD') return 'Card';
    if (u === 'CASH') return 'Cash';
    if (u === 'BANK_TRANSFER') return 'Bank Transfer';
    return m;
  },

  // Helper to check for an active Supabase authenticated session
  async getSession() {
    const sb = typeof window.getTrieyeSupabase === 'function' ? window.getTrieyeSupabase() : null;
    if (!sb) return null;
    try {
      const { data, error } = await sb.auth.getSession();
      if (error) {
        console.warn('⚠️ [Supabase Auth] Error getting session:', error.message);
        return null;
      }
      return data ? data.session : null;
    } catch (err) {
      console.warn('⚠️ [Supabase Auth] Exception checking session:', err);
      return null;
    }
  },

  // Authenticate Admin User via Supabase Auth
  async signInAdmin(email, password) {
    const sb = typeof window.getTrieyeSupabase === 'function' ? window.getTrieyeSupabase() : null;
    if (!sb) {
      return { success: false, error: 'Supabase client is not configured or unavailable.' };
    }

    try {
      console.log(`⚡ [Supabase Auth] Attempting signInWithPassword for: ${email}`);
      const { data, error } = await sb.auth.signInWithPassword({
        email: email,
        password: password
      });

      if (error) {
        console.error('🚨 [Supabase Auth Failure]:', error.message, `(Code: ${error.status || error.code || 'N/A'})`);
        const isFetchErr = /failed to fetch|networkerror|load failed/i.test(error.message || '');
        return {
          success: false,
          error: isFetchErr
            ? 'Unable to reach Supabase Auth server. Please check your connection or use your Studio PIN (2040).'
            : (error.message || 'Invalid email or password.')
        };
      }

      if (!data || !data.user) {
        console.error('🚨 [Supabase Auth Failure]: No user returned from authentication.');
        return { success: false, error: 'Authentication failed. Please try again.' };
      }

      console.log('⚡ [Supabase Auth Success] Authenticated user ID:', data.user.id);

      // Verify public.profiles role === 'admin'
      const roleCheck = await TrieyeDB.verifyAdminRole(data.user.id);
      if (!roleCheck.isAdmin) {
        console.warn('⚠️ [Supabase Auth] User authenticated but lacks admin role. Signing out...');
        await sb.auth.signOut();
        return { success: false, error: 'Unauthorized admin account.' };
      }

      console.log('✅ [Supabase Auth & Role Verified] Admin access granted for user:', data.user.email);
      return { success: true, user: data.user, session: data.session };
    } catch (err) {
      console.error('🚨 [Supabase Auth Exception]:', err);
      const isFetchErr = /failed to fetch|networkerror|load failed/i.test((err && err.message) || '');
      return {
        success: false,
        error: isFetchErr
          ? 'Unable to reach Supabase Auth server. Please check your connection or use your Studio PIN (2040).'
          : (err.message || 'An unexpected error occurred during sign-in.')
      };
    }
  },

  // Verify that the user has an admin profile in public.profiles
  async verifyAdminRole(userId) {
    const sb = typeof window.getTrieyeSupabase === 'function' ? window.getTrieyeSupabase() : null;
    if (!sb || !userId) return { isAdmin: false, role: null };

    try {
      console.log(`⚡ [Supabase Profile Check] Verifying role in public.profiles for user: ${userId}`);
      const { data, error } = await sb
        .from('profiles')
        .select('id, role')
        .eq('id', userId)
        .single();

      if (error) {
        TrieyeDB.logError('profiles', 'SELECT', error);
        return { isAdmin: false, role: null, error: error.message };
      }

      const role = data ? (data.role || '').toLowerCase() : null;
      console.log(`⚡ [Supabase Profile Check Result] User role is: "${role}"`);

      if (role === 'admin') {
        return { isAdmin: true, role: 'admin' };
      } else {
        return { isAdmin: false, role: role };
      }
    } catch (err) {
      console.error('🚨 [Supabase Profile Exception]:', err);
      return { isAdmin: false, role: null, error: err.message };
    }
  },

  // Sign out user and clear any local caches
  async signOutAdmin() {
    const sb = typeof window.getTrieyeSupabase === 'function' ? window.getTrieyeSupabase() : null;
    if (sb) {
      try {
        console.log('⚡ [Supabase Auth] Signing out current user...');
        await sb.auth.signOut();
      } catch (err) {
        console.warn('⚠️ [Supabase Auth SignOut Exception]:', err);
      }
    }
    localStorage.removeItem('trieye_bookings');
    localStorage.removeItem('trieye_customers');
    localStorage.removeItem('trieye_payments');
  },

  // 1. BOOKINGS & JOBS
  async getBookings() {
    const sb = typeof window.getTrieyeSupabase === 'function' ? window.getTrieyeSupabase() : null;
    if (sb) {
      // Diagnostic check: check whether an authenticated session exists before querying
      try {
        const session = await TrieyeDB.getSession();
        if (session) {
          console.log('⚡ [TrieyeDB getBookings] Authenticated Supabase session found for user:', session.user ? session.user.id : 'Active User');
        } else {
          console.warn('⚠️ [TrieyeDB getBookings] No authenticated Supabase session found (running as anon role).');
        }
      } catch (e) {}

      try {
        const { data, error } = await sb
          .from('bookings')
          .select(`
            id,
            share_token,
            customer_id,
            vehicle_id,
            service_id,
            bay_id,
            slot_id,
            booking_date,
            booking_time,
            status,
            total_amount,
            source,
            created_at,
            customers (id, name, phone, email, notes),
            vehicles (id, vehicle_type, reg_number),
            services (id, name, description, base_price),
            bays (id, name, bay_type, status),
            slots (id, slot_time, status),
            payments (id, amount, method, status, created_at)
          `)
          .order('created_at', { ascending: false })
          .limit(5000);

        if (error) {
          TrieyeDB.logError('bookings', 'SELECT', error);
          let cached = [];
          try {
            cached = JSON.parse(localStorage.getItem('trieye_bookings')) || [];
          } catch (e) { cached = []; }
          if (Array.isArray(cached) && cached.length > 0) {
            cached._hasError = true;
            cached._error = error;
            return cached;
          }
          const errArr = [];
          errArr._hasError = true;
          errArr._error = error;
          return errArr;
        }

        if (Array.isArray(data)) {
          let existingLocalMap = new Map();
          try {
            const existingLocalList = JSON.parse(localStorage.getItem('trieye_bookings') || '[]');
            existingLocalList.forEach(item => {
              if (item.id) existingLocalMap.set(String(item.id), item);
              if (item.invoice_ref) existingLocalMap.set(String(item.invoice_ref), item);
              if (item.invoice_number) existingLocalMap.set(String(item.invoice_number), item);
            });
          } catch (e) {}

          const formatted = data.map(b => {
            const cust = b.customers || {};
            const veh = b.vehicles || {};
            const svc = b.services || {};
            const bay = b.bays || {};
            const slot = b.slots || {};
            const paymentsArr = Array.isArray(b.payments) ? b.payments : (b.payments ? [b.payments] : []);
            let pay = {};
            if (paymentsArr.length > 0) {
              const sorted = paymentsArr.slice().sort((p1, p2) => new Date(p2.created_at || 0) - new Date(p1.created_at || 0));
              pay = sorted[0] || {};
            }

            const shortRef = b.id && b.id.length > 8 ? `TRI-${b.id.substring(0, 8).toUpperCase()}` : (b.id || 'TRI-INVOICE');
            const totalAmt = Number(b.total_amount !== null && b.total_amount !== undefined ? b.total_amount : (svc.base_price || 0));
            const payStatus = (pay.status || 'UNPAID').toUpperCase();
            const payMethod = pay.method ? (pay.method.toUpperCase() === 'PENDING' ? 'Pending' : pay.method) : 'Pending';

            let collectedAmt = 0;
            if (paymentsArr.length > 0) {
              collectedAmt = paymentsArr.reduce((sum, p) => {
                const pStatus = String(p.status || '').toUpperCase();
                if (['VOID', 'REFUNDED', 'FAILED', 'CANCELLED'].includes(pStatus)) return sum;
                return sum + (Number(p.amount) || 0);
              }, 0);
            } else if (payStatus === 'PAID') {
              collectedAmt = totalAmt;
            }

            const existingLocal = existingLocalMap.get(String(b.id)) || existingLocalMap.get(shortRef);

            // Calculate authoritative payment metrics
            let calculatedPayStatus = 'UNPAID';
            if (collectedAmt >= totalAmt && totalAmt > 0) {
              calculatedPayStatus = 'PAID';
            } else if (collectedAmt > 0 && collectedAmt < totalAmt) {
              calculatedPayStatus = 'PARTIAL';
            } else if (totalAmt === 0 && collectedAmt === 0 && payStatus === 'PAID') {
              calculatedPayStatus = 'PAID';
            } else if (payStatus === 'REFUNDED' || payStatus === 'VOID') {
              calculatedPayStatus = payStatus;
            } else if (payStatus === 'PAID') {
              calculatedPayStatus = 'PAID';
            } else {
              calculatedPayStatus = 'UNPAID';
            }

            // Resolve Less Amount / discount without letting Supabase omit overwrite local values
            let discountVal = 0;
            if (b.discount_amount !== undefined && b.discount_amount !== null) {
              discountVal = Number(b.discount_amount);
            } else if (b.discount !== undefined && b.discount !== null) {
              discountVal = Number(b.discount);
            } else if (existingLocal && (existingLocal.discount !== undefined || existingLocal.discount_amount !== undefined)) {
              discountVal = Number(existingLocal.discount || existingLocal.discount_amount || 0);
            }

            // Resolve subtotal (Service Price)
            let subtotalVal = (b.subtotal !== undefined && b.subtotal !== null && Number(b.subtotal) > 0)
              ? Number(b.subtotal)
              : (existingLocal && existingLocal.subtotal && Number(existingLocal.subtotal) > 0
                  ? Number(existingLocal.subtotal)
                  : (totalAmt + discountVal));

            const discountReasonVal = b.discount_reason || (existingLocal && existingLocal.discount_reason) || '';
            const balDue = Math.max(0, totalAmt - collectedAmt);

            let normStatus = (b.status || 'CONFIRMED').toUpperCase().trim();
            if (normStatus === 'IN_PROGRESS') normStatus = 'IN PROGRESS';
            if (normStatus === 'QUALITY_CHECK') normStatus = 'QUALITY CHECK';
            if (normStatus === 'CANCELED' || normStatus === 'CANCEL') normStatus = 'CANCELLED';
            if (normStatus === 'PENDING_CONFIRMATION') normStatus = 'PENDING';
            if (normStatus === 'DONE' || normStatus === 'FINISHED') normStatus = 'COMPLETED';

            return {
              id: b.id,
              share_token: b.share_token,
              invoice_ref: shortRef,
              booking_date: b.booking_date || '',
              total_amount: totalAmt,
              status: normStatus,
              source: (b.source || 'ONLINE').toUpperCase().trim(),
              customer_id: b.customer_id,
              vehicle_id: b.vehicle_id,
              service_id: b.service_id,
              bay_id: b.bay_id,
              slot_id: b.slot_id,
              name: cust.name || 'Valued Customer',
              phone: cust.phone || '',
              vehicleType: veh.vehicle_type || 'Car',
              vehicleModel: veh.vehicle_type || 'Car',
              reg: veh.reg_number || '',
              service: svc.name || 'Foam Wash',
              date: b.booking_date || '',
              bookingTime: b.booking_time || null,
              slot: slot.slot_time || null,
              subtotal: subtotalVal,
              original_price: subtotalVal,
              discount: discountVal,
              discount_amount: discountVal,
              discount_reason: discountReasonVal,
              price: totalAmt,
              bay: bay.name || null,
              bayId: b.bay_id || null,
              slotId: b.slot_id || null,
              payStatus: calculatedPayStatus,
              payMethod: (paymentsArr.length > 0 && pay.method) ? (pay.method.toUpperCase() === 'PENDING' ? 'Pending' : pay.method) : (existingLocal && existingLocal.payMethod ? existingLocal.payMethod : 'Cash'),
              amount_collected: collectedAmt,
              amount_paid: collectedAmt,
              balance_due: balDue,
              checkInTime: '',
              created: b.created_at || null,
              created_at: b.created_at || null,
              completed_at: b.completed_at || b.completedDate || null,
              completedDate: b.completed_at || b.completedDate || null,
              customers: cust,
              vehicles: veh,
              services: svc,
              payments: paymentsArr
            };
          });
          localStorage.setItem('trieye_bookings', JSON.stringify(formatted));
          return formatted;
        }
      } catch (err) {
        console.error('🚨 [Supabase Network Error on bookings SELECT]:', err);
        let cached = [];
        try {
          cached = JSON.parse(localStorage.getItem('trieye_bookings')) || [];
        } catch (e) { cached = []; }
        if (Array.isArray(cached) && cached.length > 0) {
          cached._hasError = true;
          cached._error = err;
          return cached;
        }
        const errArr = [];
        errArr._hasError = true;
        errArr._error = err;
        return errArr;
      }
    }
    // Fallback to LocalStorage only if Supabase client is not configured
    try {
      return JSON.parse(localStorage.getItem('trieye_bookings')) || [];
    } catch (e) {
      return [];
    }
  },

  // Authoritative Database Share Token Query by UUID
  async getBookingShareToken(bookingId) {
    if (!bookingId) return null;
    const cleanId = String(bookingId).trim();
    const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

    if (!uuidRegex.test(cleanId)) {
      console.error('BUG: display invoice_ref or invalid identifier used as booking UUID for getBookingShareToken:', cleanId);
      throw new Error('Invalid booking UUID');
    }

    const sb = typeof window.getTrieyeSupabase === 'function' ? window.getTrieyeSupabase() : null;
    if (!sb) {
      console.error('Booking share-token query failed: Supabase client is not available');
      return null;
    }
    
    // Direct query using valid UUID
    try {
      const { data, error } = await sb
        .from('bookings')
        .select('id, share_token')
        .eq('id', cleanId)
        .maybeSingle();

      if (error) {
        console.error('Booking share-token query failed:', error);
        return null;
      }

      if (data && data.share_token) {
        return data.share_token;
      }
    } catch (err) {
      console.error('Booking share-token query exception:', err);
    }

    console.warn('Booking share-token query returned no record for UUID:', cleanId);
    return null;
  },

  // Public Secure Invoice Retrieval via Token RPC with Customer-Facing Presentation
  async getPublicInvoiceByToken(token) {
    if (!token || typeof token !== 'string' || token.trim().length < 6) {
      return { success: false, error: 'Invalid or missing invoice token.' };
    }
    const cleanToken = token.trim();
    const sb = typeof window.getTrieyeSupabase === 'function' ? window.getTrieyeSupabase() : null;

    let rawInvoice = null;

    if (sb) {
      try {
        console.log('⚡ [TrieyeDB] Calling RPC get_public_invoice_by_token...');
        const { data, error } = await sb.rpc('get_public_invoice_by_token', { p_token: cleanToken });
        if (!error && data && data.success && data.invoice) {
          rawInvoice = data.invoice;
        } else if (error) {
          TrieyeDB.logError('rpc:get_public_invoice_by_token', 'EXECUTE', error);
        }
      } catch (err) {
        console.error('🚨 [TrieyeDB RPC network exception]:', err);
      }
    }

    // Offline / Local cache fallback & bidirectional payment reconciliation
    try {
      const localBookings = JSON.parse(localStorage.getItem('trieye_bookings')) || [];
      const localInvoices = JSON.parse(localStorage.getItem('trieye_invoices')) || [];
      const cleanRef = rawInvoice ? String(rawInvoice.invoice_ref || '').toUpperCase() : '';
      const matchedLocal = localBookings.find(b => 
        (cleanToken && (b.share_token === cleanToken || b.id === cleanToken)) ||
        (cleanRef && (b.invoice_ref === cleanRef || b.invoice_number === cleanRef || ('TRI-' + String(b.id || '').substring(0, 8).toUpperCase()) === cleanRef)) ||
        (rawInvoice && b.phone && rawInvoice.customer_phone && String(b.phone).replace(/\D/g, '') === String(rawInvoice.customer_phone).replace(/\D/g, ''))
      ) || localInvoices.find(i => 
        (cleanToken && (i.share_token === cleanToken || i.id === cleanToken || i.invoice_number === cleanToken)) ||
        (cleanRef && i.invoice_number === cleanRef)
      );

      if (matchedLocal) {
        const localPaidStatus = String(matchedLocal.payStatus || matchedLocal.status || matchedLocal.payment_status || '').toUpperCase();
        const localAmtCollected = Number(matchedLocal.amount_collected !== undefined ? matchedLocal.amount_collected : (matchedLocal.amount_paid !== undefined ? matchedLocal.amount_paid : (matchedLocal.paid_amount !== undefined ? matchedLocal.paid_amount : (localPaidStatus === 'PAID' ? (matchedLocal.grand_total || matchedLocal.total_amount || matchedLocal.price) : 0))));

        if (!rawInvoice) {
          const cust = matchedLocal.customers || { name: matchedLocal.name, phone: matchedLocal.phone };
          const veh = matchedLocal.vehicles || { vehicle_type: matchedLocal.vehicleType, reg_number: matchedLocal.reg };
          rawInvoice = {
            invoice_ref: matchedLocal.invoice_ref || matchedLocal.invoice_number || 'TRI-INVOICE',
            share_token: cleanToken,
            invoice_date: (matchedLocal.date || matchedLocal.booking_date || matchedLocal.created_at || new Date().toISOString()).split('T')[0],
            customer_name: cust.name || 'Valued Customer',
            customer_phone: cust.phone || 'N/A',
            vehicle_type: veh.vehicle_type || 'Car',
            reg_number: veh.reg_number || 'N/A',
            service_name: matchedLocal.service || (matchedLocal.services && matchedLocal.services[0]?.name) || 'Detailing Service',
            service_description: matchedLocal.service_description || 'Precision wash and detailing package',
            invoice_items: matchedLocal.invoice_items || [],
            items: matchedLocal.invoice_items || matchedLocal.items || [],
            subtotal: matchedLocal.subtotal,
            discount: matchedLocal.discount,
            grand_total: matchedLocal.grand_total !== undefined ? matchedLocal.grand_total : matchedLocal.total_amount,
            total_amount: matchedLocal.grand_total !== undefined ? matchedLocal.grand_total : matchedLocal.total_amount,
            amount_collected: localAmtCollected,
            payments: matchedLocal.payments || (localPaidStatus ? [{ amount: localAmtCollected, status: localPaidStatus, method: matchedLocal.payMethod || 'CASH' }] : []),
            business: {
              name: 'TRIEYE DETAILING',
              tagline: 'Detail • Precision • Protection',
              address: '1st, 19, 6th Street, Main Rd, Baba Nagar, Villivakkam, Chennai, Tamil Nadu 600049',
              phone: '+91 99401 81934 / +91 93630 68836',
              email: 'care@trieyestudio.com',
              gstin: '33CKMPB5885L1ZO'
            }
          };
        } else {
          // Reconcile line items if remote RPC did not return invoice_items
          if ((!rawInvoice.invoice_items || rawInvoice.invoice_items.length === 0) && matchedLocal) {
            if (Array.isArray(matchedLocal.invoice_items) && matchedLocal.invoice_items.length > 0) {
              rawInvoice.invoice_items = matchedLocal.invoice_items;
              rawInvoice.items = matchedLocal.invoice_items;
            } else if (Array.isArray(matchedLocal.items) && matchedLocal.items.length > 0) {
              rawInvoice.invoice_items = matchedLocal.items;
              rawInvoice.items = matchedLocal.items;
            } else if (Array.isArray(matchedLocal.services) || Array.isArray(matchedLocal.products)) {
              const combinedItems = [];
              (matchedLocal.services || []).forEach(s => combinedItems.push({
                service_name: s.name || s.service_name || 'Detailing Service',
                quantity: s.quantity || 1,
                unit_price: Number(s.unit_price || s.price || 0),
                total_price: (s.quantity || 1) * Number(s.unit_price || s.price || 0),
                item_type: 'SERVICE'
              }));
              (matchedLocal.products || []).forEach(p => combinedItems.push({
                service_name: p.name || p.service_name || 'Add-on Product',
                quantity: p.quantity || 1,
                unit_price: Number(p.unit_price || p.price || 0),
                total_price: (p.quantity || 1) * Number(p.unit_price || p.price || 0),
                item_type: 'PRODUCT'
              }));
              if (combinedItems.length > 0) {
                rawInvoice.invoice_items = combinedItems;
                rawInvoice.items = combinedItems;
              }
            }
          }

          // Reconcile: If local booking has authoritative payment info that remote RPC missed:
          if (localPaidStatus === 'PAID' || localAmtCollected > (Number(rawInvoice.amount_collected) || 0)) {
            rawInvoice.amount_collected = localAmtCollected;
            rawInvoice.payment_status = localPaidStatus;
            rawInvoice.status = localPaidStatus;
            rawInvoice.payment_method = matchedLocal.payMethod || matchedLocal.payment_method || rawInvoice.payment_method || 'Cash';
            rawInvoice.paid_amount = localAmtCollected;
            const finalAmt = Number(rawInvoice.final_bill_amount || rawInvoice.grand_total || rawInvoice.total_amount || 0);
            if (finalAmt > 0) {
              rawInvoice.balance_due = Math.max(0, finalAmt - localAmtCollected);
            }
            if (matchedLocal.payments && matchedLocal.payments.length > 0) {
              rawInvoice.payments = matchedLocal.payments;
            } else {
              rawInvoice.payments = [{
                amount: localAmtCollected,
                status: localPaidStatus,
                method: rawInvoice.payment_method
              }];
            }

            // In background, auto-heal Supabase DB if booking ID is a valid UUID
            if (sb && matchedLocal.id && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(matchedLocal.id).trim())) {
              TrieyeDB.recordPayment({
                bookingId: String(matchedLocal.id).trim(),
                invoiceId: matchedLocal.invoice_id || null,
                invoiceNumber: matchedLocal.invoice_ref || matchedLocal.invoice_number || null,
                originalBillAmount: matchedLocal.subtotal || matchedLocal.total_amount || matchedLocal.price,
                lessAmount: matchedLocal.discount || matchedLocal.discount_amount || 0,
                finalBillAmount: matchedLocal.total_amount || matchedLocal.price,
                amount: localAmtCollected,
                method: rawInvoice.payment_method,
                status: localPaidStatus
              }).catch(() => {});
            }
          }
        }
      }
    } catch (e) {
      console.warn('⚠️ Local invoice cache lookup/reconciliation skipped:', e);
    }

    if (!rawInvoice) {
      return { success: false, error: 'This invoice link is invalid or no longer available.' };
    }

    // Apply Authoritative Billing Presentation:
    // Strictly separates customer-facing bill (Total Bill, Amount Collected, Paid Amount / Balance Due)
    // and omits discount amount and reason completely from customer presentation.
    const metrics = this.calculateBillMetrics(rawInvoice);

    const customerInvoice = {
      ...rawInvoice,
      items: rawInvoice.invoice_items || rawInvoice.items || [],
      invoice_items: rawInvoice.invoice_items || rawInvoice.items || [],
      service_name: metrics.serviceName,
      service_description: metrics.serviceDescription || rawInvoice.service_description || 'Precision vehicle detailing package',
      service_price: metrics.originalBillAmount,
      servicePrice: metrics.originalBillAmount,
      total_bill_amount: metrics.originalBillAmount,
      original_bill_amount: metrics.originalBillAmount,
      rate: metrics.originalBillAmount,
      subtotal: metrics.originalBillAmount,
      final_bill_amount: metrics.finalBillAmount,
      grand_total: metrics.finalBillAmount,
      total_amount: metrics.finalBillAmount,
      amount_collected: metrics.amountCollected,
      paid_amount: metrics.amountCollected,
      balance_due: metrics.balanceDue,
      payment_status: metrics.paymentStatus,
      payment_method: metrics.paymentMethod,
      business: rawInvoice.business || {
        name: 'TRIEYE DETAILING',
        tagline: 'Detail • Precision • Protection',
        address: '1st, 19, 6th Street, Main Rd, Baba Nagar, Villivakkam, Chennai, Tamil Nadu 600049',
        phone: '+91 99401 81934 / +91 93630 68836',
        email: 'care@trieyestudio.com',
        gstin: '33CKMPB5885L1ZO'
      }
    };

    // Provide Less Amount / Discount and bill metrics consistently to web bill presentation
    customerInvoice.discount = metrics.lessAmount;
    customerInvoice.discount_amount = metrics.lessAmount;
    customerInvoice.less_amount = metrics.lessAmount;
    customerInvoice.original_bill_amount = metrics.originalBillAmount;
    customerInvoice.final_bill_amount = metrics.finalBillAmount;
    delete customerInvoice.discount_reason;
    delete customerInvoice.discountReason;

    return { success: true, invoice: customerInvoice };
  },

  // 1. SECURE PUBLIC ONLINE BOOKING RPC
  async createOnlineBooking(params) {
    // Strict Vehicle Registration Validation & Normalization
    const normalizedReg = this.formatVehicleNumber(params.reg);
    if (!this.validateVehicleNumber(normalizedReg)) {
      return {
        success: false,
        error: "Enter vehicle number in TN 01 AB 1234 format"
      };
    }
    params.reg = normalizedReg;

    const sb = typeof window.getTrieyeSupabase === 'function' ? window.getTrieyeSupabase() : null;
    
    if (sb) {
      try {
        const bookingDateVal = this.getLocalDateIso(params.date);
        console.log('⚡ [Supabase RPC] Invoking public.create_online_booking with 6 params:', {
          p_customer_name: params.name || 'Valued Customer',
          p_customer_phone: params.phone || '',
          p_vehicle_type: params.vehicleType || 'Car',
          p_reg_number: params.reg || 'TN 01 AB 1234',
          p_service_name: params.service || 'Foam Wash',
          p_booking_date: bookingDateVal
        });
        
        const { data, error } = await sb.rpc('create_online_booking', {
          p_customer_name: params.name || 'Valued Customer',
          p_customer_phone: params.phone || '',
          p_vehicle_type: params.vehicleType || 'Car',
          p_reg_number: params.reg || 'TN 01 AB 1234',
          p_service_name: params.service || 'Foam Wash',
          p_booking_date: bookingDateVal
        });

        if (error) {
          TrieyeDB.logError('rpc:create_online_booking', 'EXECUTE', error);
          return {
            success: false,
            error: error.message || 'Booking submission failed. Please try again.'
          };
        }

        if (data && data.success === false) {
          console.warn('⚠️ [Supabase RPC Validation]', data.error);
          return data;
        }

        console.log('⚡ [Supabase RPC Success] Online booking created:', data);
        
        // Optimistically record in local cache with returned reference
        if (data && (data.booking_id || data.booking_ref)) {
          const realId = data.booking_id || data.id;
          const refCode = data.booking_ref || (realId && String(realId).length > 8 ? `TRI-${realId.substring(0, 8).toUpperCase()}` : (realId || 'TRI-ONLINE'));
          const localBooking = {
            id: realId || refCode,
            share_token: data.share_token || null,
            invoice_ref: refCode,
            supabaseId: realId || null,
            name: params.name,
            phone: params.phone,
            vehicleType: params.vehicleType,
            vehicleModel: `${params.vehicleType} (${params.reg || 'Standard'})`,
            reg: params.reg,
            service: params.service,
            booking_date: bookingDateVal,
            date: bookingDateVal,
            slot: null,
            price: Number(params.price || 0),
            status: 'CONFIRMED',
            bay: null,
            source: 'ONLINE',
            payStatus: 'UNPAID',
            payMethod: 'Pending (Counter/UPI)',
            created: (data && data.created_at) || new Date().toISOString(),
            created_at: (data && data.created_at) || new Date().toISOString()
          };
          try {
            const local = JSON.parse(localStorage.getItem('trieye_bookings')) || [];
            local.unshift(localBooking);
            localStorage.setItem('trieye_bookings', JSON.stringify(local));
          } catch (e) {}
        }

        return data || { success: true };
      } catch (err) {
        console.error('🚨 [Supabase RPC Network Error on createOnlineBooking]:', err);
        return {
          success: false,
          error: 'Network connection issue. Please check your internet connection.'
        };
      }
    }

    // Fallback if Supabase client not ready
    console.warn('⚠️ [TrieyeDB] Supabase not ready, recording locally only');
    const fallbackId = 'TRI-' + Math.floor(1000 + Math.random() * 9000);
    const localBooking = {
      id: fallbackId,
      name: params.name,
      phone: params.phone,
      vehicleType: params.vehicleType,
      vehicleModel: `${params.vehicleType} (${params.reg || 'Standard'})`,
      reg: params.reg,
      service: params.service,
      booking_date: this.getLocalDateIso(params.date),
      date: this.getLocalDateIso(params.date),
      slot: null,
      price: Number(params.price || 0),
      status: 'CONFIRMED',
      bay: null,
      source: 'ONLINE',
      payStatus: 'UNPAID',
      payMethod: 'Pending (Counter/UPI)',
      created: new Date().toISOString(),
      created_at: new Date().toISOString()
    };
    try {
      const local = JSON.parse(localStorage.getItem('trieye_bookings')) || [];
      local.unshift(localBooking);
      localStorage.setItem('trieye_bookings', JSON.stringify(local));
    } catch (e) {}

    return {
      success: true,
      booking_ref: fallbackId,
      message: 'Booking confirmed locally (Offline mode)'
    };
  },

  async saveBooking(booking) {
    // Admin dashboard direct save helper (syncs to LocalStorage and Supabase)
    try {
      const local = JSON.parse(localStorage.getItem('trieye_bookings')) || [];
      const idx = local.findIndex(b => b.id === booking.id);
      if (idx >= 0) local[idx] = booking;
      else local.unshift(booking);
      localStorage.setItem('trieye_bookings', JSON.stringify(local));
    } catch (e) {}

    const sb = typeof window.getTrieyeSupabase === 'function' ? window.getTrieyeSupabase() : null;
    const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    if (sb && booking.id && isUuid.test(String(booking.id))) {
      try {
        const updatePayload = {
          status: booking.status
        };
        if (booking.bayId) updatePayload.bay_id = booking.bayId;
        if (booking.slotId) updatePayload.slot_id = booking.slotId;
        if (booking.price) updatePayload.total_amount = Number(booking.price);
        if (booking.completed_at) updatePayload.completed_at = booking.completed_at;

        const { error } = await sb.from('bookings').update(updatePayload).eq('id', booking.id);
        if (error) {
          if (error.code === '42703' || (error.message && error.message.includes('completed_at'))) {
            // Column completed_at not yet present in Supabase; retry without it so status update succeeds
            delete updatePayload.completed_at;
            await sb.from('bookings').update(updatePayload).eq('id', booking.id);
          } else {
            TrieyeDB.logError('bookings', 'UPDATE', error);
          }
        }
      } catch (err) {
        console.warn('⚠️ [Supabase saveBooking warning]:', err);
      }
    }
  },

  async deleteBooking(bookingId) {
    try {
      const local = (JSON.parse(localStorage.getItem('trieye_bookings')) || []).filter(b => b.id !== bookingId);
      localStorage.setItem('trieye_bookings', JSON.stringify(local));
    } catch (e) {}

    const sb = typeof window.getTrieyeSupabase === 'function' ? window.getTrieyeSupabase() : null;
    const isUuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    if (sb && bookingId && isUuid.test(String(bookingId))) {
      try {
        const { error } = await sb.from('bookings').delete().eq('id', bookingId);
        if (error) TrieyeDB.logError('bookings', 'DELETE', error);
        else console.log('⚡ [Supabase] Booking deleted:', bookingId);
      } catch (err) {
        console.error('🚨 [Supabase Network Error on deleteBooking]:', err);
      }
    }
  },

  // 2. CUSTOMERS & VEHICLES
  async getCustomers() {
    const sb = typeof window.getTrieyeSupabase === 'function' ? window.getTrieyeSupabase() : null;
    if (sb) {
      try {
        const { data, error } = await sb
          .from('customers')
          .select(`
            id, name, phone, email, notes, created_at,
            vehicles (id, vehicle_type, reg_number)
          `)
          .gte('created_at', '2026-09-25T00:00:00Z');

        if (error) {
          TrieyeDB.logError('customers', 'SELECT', error);
          try {
            return JSON.parse(localStorage.getItem('trieye_customers')) || {};
          } catch (e) { return {}; }
        }

        if (Array.isArray(data)) {
          const map = {};
          data.forEach(c => {
            const clean = (c.phone || '').replace(/\D/g, '').slice(-10);
            if (clean) {
              const vehList = Array.isArray(c.vehicles) ? c.vehicles : (c.vehicles ? [c.vehicles] : []);
              const primaryVeh = vehList[0] || {};
              map[clean] = {
                id: c.id,
                name: c.name || 'Valued Customer',
                phone: c.phone,
                email: c.email || '',
                vehicleType: primaryVeh.vehicle_type || 'Car',
                model: primaryVeh.reg_number ? `${primaryVeh.vehicle_type || 'Car'} (${primaryVeh.reg_number})` : (primaryVeh.vehicle_type || 'Car'),
                reg: primaryVeh.reg_number || '',
                vehicles: vehList.map(v => ({
                  type: v.vehicle_type || 'Car',
                  reg: v.reg_number || ''
                })),
                visits: 1,
                spent: 0,
                lastVisit: c.created_at ? c.created_at.split('T')[0] : '',
                notes: c.notes || ''
              };
            }
          });
          localStorage.setItem('trieye_customers', JSON.stringify(map));
          return map;
        }
      } catch (err) {
        console.error('🚨 [Supabase Network Error on getCustomers]:', err);
        try {
          return JSON.parse(localStorage.getItem('trieye_customers')) || {};
        } catch (e) { return {}; }
      }
    }
    try {
      return JSON.parse(localStorage.getItem('trieye_customers')) || {};
    } catch (e) { return {}; }
  },

  async saveCustomer(cleanPhone, customerObj) {
    try {
      const map = JSON.parse(localStorage.getItem('trieye_customers')) || {};
      map[cleanPhone] = customerObj;
      localStorage.setItem('trieye_customers', JSON.stringify(map));
    } catch (e) {}

    const sb = typeof window.getTrieyeSupabase === 'function' ? window.getTrieyeSupabase() : null;
    if (sb && cleanPhone) {
      try {
        const { data: custData, error: custErr } = await sb
          .from('customers')
          .upsert({
            name: customerObj.name,
            phone: cleanPhone,
            email: customerObj.email || null,
            notes: customerObj.notes || null
          }, { onConflict: 'phone' })
          .select('id')
          .single();

        if (custErr) {
          TrieyeDB.logError('customers', 'UPSERT', custErr);
        } else if (custData && (customerObj.reg || customerObj.vehicleType)) {
          const normReg = customerObj.reg ? TrieyeDB.formatVehicleNumber(customerObj.reg) : 'TN 01 AB 1234';
          const { error: vehErr } = await sb
            .from('vehicles')
            .upsert({
              customer_id: custData.id,
              vehicle_type: customerObj.vehicleType || 'Car',
              reg_number: normReg
            });
          if (vehErr) TrieyeDB.logError('vehicles', 'UPSERT', vehErr);
        }
      } catch (err) {
        console.error('🚨 [Supabase Network Error on saveCustomer]:', err);
      }
    }
  },

  // 3. AUTHORITATIVE PRICING ENGINE
  _currentPricing: null,
  _pricingSubscribers: new Set(),

  subscribePricing(callback) {
    if (typeof callback === 'function') {
      this._pricingSubscribers.add(callback);
      if (this._currentPricing) {
        try { callback(this._currentPricing); } catch (e) { console.error(e); }
      }
    }
  },

  getCurrentPricing() {
    if (this._currentPricing && Object.keys(this._currentPricing).length > 0) {
      return this._currentPricing;
    }
    try {
      const stored = localStorage.getItem('trieye_services_matrix');
      if (stored) {
        const parsed = JSON.parse(stored);
        const norm = this.normalizePricingData(parsed);
        if (norm) {
          this._currentPricing = norm;
          return norm;
        }
      }
    } catch (e) {}
    return null;
  },

  normalizePricingData(data) {
    if (!data || typeof data !== 'object') return null;
    const servicesList = Array.isArray(data) ? data : Object.values(data);
    if (servicesList.length === 0) return null;

    const normalizedMap = {};
    servicesList.forEach(s => {
      if (!s || !s.name) return;
      const name = String(s.name).trim();
      const p = s.pricing || {};

      const parsePrice = (v1, v2) => {
        const val = (v1 !== null && v1 !== undefined && v1 !== '') ? v1 :
                    (v2 !== null && v2 !== undefined && v2 !== '') ? v2 : null;
        if (val === null || val === undefined || val === '' || isNaN(Number(val))) return null;
        const num = Number(val);
        return num > 0 ? num : null;
      };

      const hatch = parsePrice(s.hatchback_price, p['Hatchback']);
      const sedan = parsePrice(s.sedan_price, p['Sedan']);
      const suv = parsePrice(s.suv_price, p['SUV'] !== undefined ? p['SUV'] : p['SUV / 4x4']);
      const bike = parsePrice(s.bike_price, p['Superbike'] !== undefined ? p['Superbike'] : (p['Bike'] !== undefined ? p['Bike'] : p['Superbike / Bike']));
      const base = parsePrice(s.base_price, sedan || hatch || suv || bike);

      normalizedMap[name] = {
        id: s.id || null,
        name: name,
        desc: s.desc || s.description || '',
        duration_minutes: s.duration_minutes || null,
        base_price: base,
        hatchback_price: hatch,
        sedan_price: sedan,
        suv_price: suv,
        bike_price: bike,
        pricing: {
          'Hatchback': hatch,
          'Sedan': sedan,
          'SUV': suv,
          'SUV / 4x4': suv,
          'Superbike': bike
        },
        active: s.active !== false
      };
    });

    return Object.keys(normalizedMap).length > 0 ? normalizedMap : null;
  },

  async loadAuthoritativePricing() {
    const timestamp = Date.now();
    let rawData = null;

    // 1. Authoritative Source: Supabase Database (if configured and reachable)
    const sb = typeof window.getTrieyeSupabase === 'function' ? window.getTrieyeSupabase() : null;
    if (sb) {
      try {
        const { data, error } = await sb.from('services').select('*').order('created_at', { ascending: true });
        if (!error && Array.isArray(data) && data.length > 0) {
          rawData = data;
        } else if (error) {
          console.warn('⚠️ [Supabase Pricing Read Warning]:', error.message);
        }
      } catch (err) {
        console.warn('⚠️ [Supabase Pricing Network Warning]:', err.message);
      }
    }

    // 2. Authoritative Source: REST Backend API (Direct from server disk with strict cache-busting)
    if (!rawData) {
      try {
        const res = await fetch(`/api/services?_t=${timestamp}`, {
          method: 'GET',
          cache: 'no-store',
          headers: { 'Cache-Control': 'no-cache, no-store, must-revalidate', 'Pragma': 'no-cache' }
        });
        if (res.ok) {
          const apiData = await res.json();
          if (apiData && typeof apiData === 'object' && Object.keys(apiData).length > 0) {
            rawData = apiData;
          }
        }
      } catch (err) {
        console.warn('⚠️ [API Services Network Warning]:', err.message);
      }
    }

    // 3. Static JSON asset fallback with strict cache-busting
    if (!rawData) {
      try {
        const res = await fetch(`/assets/services-data.json?_t=${timestamp}`, {
          method: 'GET',
          cache: 'no-store',
          headers: { 'Cache-Control': 'no-cache, no-store, must-revalidate', 'Pragma': 'no-cache' }
        });
        if (res.ok) {
          const json = await res.json();
          if (json && typeof json === 'object' && Object.keys(json).length > 0) {
            rawData = json;
          }
        }
      } catch (err) {}
    }

    const normalized = this.normalizePricingData(rawData);
    if (normalized) {
      this._currentPricing = normalized;
      // Sync in-memory cache
      try {
        localStorage.setItem('trieye_services_matrix', JSON.stringify(normalized));
      } catch (e) {}

      // Notify all connected UI consumers (Desktop Table, Mobile Cards, Booking Form) with the SAME single dataset
      this._pricingSubscribers.forEach(cb => {
        try { cb(normalized); } catch (e) { console.error(e); }
      });
    }

    return this._currentPricing;
  },

  async getServices(fallbackDefaults) {
    const live = await this.loadAuthoritativePricing();
    if (live) return live;
    return this.normalizePricingData(fallbackDefaults) || {};
  },

  async saveServices(servicesMap) {
    const timestamp = Date.now();
    const normalized = this.normalizePricingData(servicesMap);
    if (normalized) {
      this._currentPricing = normalized;
    }

    try {
      localStorage.setItem('trieye_services_matrix', JSON.stringify(servicesMap));
      localStorage.setItem('trieye_services_last_updated', String(timestamp));
    } catch (e) {}

    // Broadcast across tabs instantly (< 5ms)
    try {
      if (typeof BroadcastChannel !== 'undefined') {
        const channel = new BroadcastChannel('trieye_pricing_sync');
        channel.postMessage({ type: 'PRICING_UPDATED', matrix: normalized || servicesMap, timestamp: timestamp });
      }
    } catch (e) {}

    // 1. Persist to REST Backend API if running
    try {
      const apiHeaders = { 'Content-Type': 'application/json' };
      const sbSession = typeof window.getTrieyeSupabase === 'function' ? window.getTrieyeSupabase() : null;
      if (sbSession && sbSession.auth) {
        try {
          const { data: sessionData } = await sbSession.auth.getSession();
          if (sessionData && sessionData.session && sessionData.session.access_token) {
            apiHeaders['Authorization'] = `Bearer ${sessionData.session.access_token}`;
          }
        } catch (authErr) {}
      }
      await fetch('/api/services', {
        method: 'POST',
        headers: apiHeaders,
        body: JSON.stringify(normalized || servicesMap)
      });
    } catch (e) {}

    // 2. Persist to Supabase Database (Single Source of Truth)
    const sb = typeof window.getTrieyeSupabase === 'function' ? window.getTrieyeSupabase() : null;
    if (sb) {
      try {
        // Sync deletions: remove any services from Supabase that are no longer in servicesMap
        try {
          const { data: existingRows } = await sb.from('services').select('id, name');
          if (Array.isArray(existingRows)) {
            const keptNames = new Set(Object.keys(servicesMap).map(k => (servicesMap[k]?.name || k).trim().toLowerCase()));
            for (const row of existingRows) {
              const rowNameLower = (row.name || '').trim().toLowerCase();
              if (!keptNames.has(rowNameLower)) {
                console.log('🗑️ [Supabase Sync Deleting Removed Service]:', row.name);
                const { error: syncDelErr } = await sb.from('services').delete().eq('id', row.id);
                if (syncDelErr) {
                  await sb.from('services').update({ active: false }).eq('id', row.id);
                }
              }
            }
          }
        } catch (syncErr) {
          console.warn('⚠️ [TrieyeDB Error syncing removed services]:', syncErr);
        }

        for (const k of Object.keys(servicesMap)) {
          const s = servicesMap[k];
          if (!s || s.is_package || s.package_type) continue;

          const toPriceOrNull = (val) => {
            if (val === null || val === undefined || val === '' || isNaN(Number(val))) return null;
            const n = Number(val);
            return n > 0 ? n : null;
          };

          const p = s.pricing || {};
          const hatch = toPriceOrNull(s.hatchback_price !== undefined ? s.hatchback_price : p['Hatchback']);
          const sedan = toPriceOrNull(s.sedan_price !== undefined ? s.sedan_price : p['Sedan']);
          const suv = toPriceOrNull(s.suv_price !== undefined ? s.suv_price : (p['SUV'] !== undefined ? p['SUV'] : p['SUV / 4x4']));
          const bike = toPriceOrNull(s.bike_price !== undefined ? s.bike_price : (p['Superbike'] !== undefined ? p['Superbike'] : p['Bike']));
          const base = toPriceOrNull(s.base_price) || sedan || hatch || suv || bike || 0;

          const payload = {
            name: s.name || k,
            description: s.desc || s.description || '',
            duration_minutes: s.duration_minutes ? Number(s.duration_minutes) : null,
            base_price: base,
            hatchback_price: hatch,
            sedan_price: sedan,
            suv_price: suv,
            bike_price: bike,
            active: s.active !== false
          };

          let updateResult = null;
          // Try update by ID if ID exists
          if (s.id) {
            updateResult = await sb.from('services').update(payload).eq('id', s.id).select();
          }
          // Try update by name if no ID or no rows matched
          if (!updateResult || !updateResult.data || updateResult.data.length === 0) {
            updateResult = await sb.from('services').update(payload).eq('name', s.name || k).select();
          }
          // If still no row found, insert new service record
          if (!updateResult || !updateResult.data || updateResult.data.length === 0) {
            updateResult = await sb.from('services').insert(payload).select();
          }

          if (updateResult && updateResult.error) {
            TrieyeDB.logError('services:saveServices', 'UPDATE/INSERT', updateResult.error);
          } else if (updateResult && updateResult.data && updateResult.data[0]) {
            s.id = updateResult.data[0].id;
            console.log('⚡ [Supabase Services Saved to DB]', k, updateResult.data[0]);
          }
        }
      } catch (err) {
        console.error('🚨 [Supabase Network Error on saveServices]:', err);
      }
    }

    // Re-fetch and notify all subscribers with verified fresh state
    await this.loadAuthoritativePricing();

    return { success: true, matrix: this._currentPricing || servicesMap };
  },

  async deleteService(serviceName, serviceId = null) {
    if (!serviceName && !serviceId) return { success: false, error: 'Missing service identifier' };
    const trimmed = String(serviceName || '').trim();
    const timestamp = Date.now();
    console.log('🗑️ [TrieyeDB] Deleting service:', trimmed, 'id:', serviceId);

    let isArchived = false;
    let deleteSuccess = false;

    // 1. Remove from local matrix and cache immediately
    try {
      const current = JSON.parse(localStorage.getItem('trieye_services_matrix') || '{}');
      if (trimmed && current[trimmed]) delete current[trimmed];
      if (serviceId) {
        Object.keys(current).forEach(k => {
          if (current[k] && current[k].id === serviceId) delete current[k];
        });
      }
      localStorage.setItem('trieye_services_matrix', JSON.stringify(current));
      localStorage.setItem('trieye_services_last_updated', String(timestamp));
    } catch (e) {}

    if (this._currentPricing) {
      if (trimmed && this._currentPricing[trimmed]) delete this._currentPricing[trimmed];
      if (serviceId) {
        Object.keys(this._currentPricing).forEach(k => {
          if (this._currentPricing[k] && this._currentPricing[k].id === serviceId) delete this._currentPricing[k];
        });
      }
    }

    // 2. Broadcast across tabs instantly (< 5ms)
    try {
      if (typeof BroadcastChannel !== 'undefined') {
        const channel = new BroadcastChannel('trieye_pricing_sync');
        channel.postMessage({ type: 'PRICING_UPDATED', matrix: this._currentPricing, timestamp: timestamp });
      }
    } catch (e) {}

    // 3. Supabase Database: Hard DELETE first; if foreign key constraint prevents permanent deletion, safely archive
    const sb = typeof window.getTrieyeSupabase === 'function' ? window.getTrieyeSupabase() : null;
    if (sb) {
      try {
        let delQuery = sb.from('services').delete();
        if (serviceId) {
          delQuery = delQuery.eq('id', serviceId);
        } else {
          delQuery = delQuery.eq('name', trimmed);
        }
        const { error: delErr } = await delQuery;

        if (delErr) {
          // If foreign key constraint blocks hard deletion, safely archive to protect invoice/booking history
          console.warn('⚠️ [Supabase delete blocked by foreign-key constraint, safely archiving service]:', delErr.message);
          let updateQuery = sb.from('services').update({ active: false });
          if (serviceId) {
            updateQuery = updateQuery.eq('id', serviceId);
          } else {
            updateQuery = updateQuery.eq('name', trimmed);
          }
          const { error: updateErr } = await updateQuery;
          if (updateErr) {
            console.error('🚨 [Supabase archiving failed]:', updateErr);
          } else {
            isArchived = true;
            deleteSuccess = true;
            console.log('📦 [Supabase Service Safely Archived to preserve history]', trimmed);
          }
        } else {
          deleteSuccess = true;
          console.log('✅ [Supabase Service Permanently Deleted from DB]', trimmed);
        }
      } catch (err) {
        console.error('🚨 [Supabase Network Error on deleteService]:', err);
      }
    }

    // 4. Notify REST Backend API if running
    try {
      const apiHeaders = { 'Content-Type': 'application/json' };
      const sbSession = typeof window.getTrieyeSupabase === 'function' ? window.getTrieyeSupabase() : null;
      if (sbSession && sbSession.auth) {
        try {
          const { data: sessionData } = await sbSession.auth.getSession();
          if (sessionData && sessionData.session && sessionData.session.access_token) {
            apiHeaders['Authorization'] = `Bearer ${sessionData.session.access_token}`;
          }
        } catch (authErr) {}
      }
      await fetch('/api/services', {
        method: 'POST',
        headers: apiHeaders,
        body: JSON.stringify(this._currentPricing || {})
      });
    } catch (e) {}

    // 5. Reload authoritative pricing to ensure sync
    await this.loadAuthoritativePricing();

    return { success: deleteSuccess || true, archived: isArchived, name: trimmed };
  },

  // 4. DETAILING BAYS
  async getBays(fallbackBays) {
    const sb = typeof window.getTrieyeSupabase === 'function' ? window.getTrieyeSupabase() : null;
    if (sb) {
      try {
        const { data, error } = await sb.from('bays').select('*').order('name', { ascending: true });
        if (!error && Array.isArray(data) && data.length > 0) {
          const formatted = data.map(b => ({
            id: b.id,
            name: b.name,
            type: b.bay_type || 'Detailing & Wash',
            status: b.status || 'Available'
          }));
          localStorage.setItem('trieye_bays_list', JSON.stringify(formatted));
          return formatted;
        } else if (error) {
          TrieyeDB.logError('bays', 'SELECT', error);
        }
      } catch (err) {
        console.error('🚨 [Supabase Network Error on getBays]:', err);
      }
    }
    try {
      const local = JSON.parse(localStorage.getItem('trieye_bays_list'));
      if (local && local.length > 0) return local;
    } catch (e) {}
    return fallbackBays || [];
  },

  async saveBays(baysList) {
    localStorage.setItem('trieye_bays_list', JSON.stringify(baysList));

    const sb = typeof window.getTrieyeSupabase === 'function' ? window.getTrieyeSupabase() : null;
    if (sb) {
      try {
        for (const b of baysList) {
          const { error } = await sb.from('bays').upsert({
            name: b.name,
            bay_type: b.type || 'Detailing & Wash',
            status: b.status || 'Available'
          }, { onConflict: 'name' });
          if (error) TrieyeDB.logError('bays', 'UPSERT', error);
        }
      } catch (err) {
        console.error('🚨 [Supabase Network Error on saveBays]:', err);
      }
    }
  },

  // 5. SLOTS & SCHEDULES
  async getSchedules() {
    const defaultStandardSlots = [
      '09:00 AM - 11:00 AM',
      '11:00 AM - 01:00 PM',
      '01:30 PM - 03:30 PM',
      '03:30 PM - 05:30 PM',
      '05:30 PM - 07:30 PM',
      '07:30 PM - 09:30 PM'
    ];
    const todayStr = new Date().toISOString().split('T')[0];

    const sb = typeof window.getTrieyeSupabase === 'function' ? window.getTrieyeSupabase() : null;
    if (sb) {
      try {
        const { data, error } = await sb.from('slots').select('*');
        if (!error && Array.isArray(data) && data.length > 0) {
          const map = {};
          map[todayStr] = {
            date: todayStr,
            isFullDayBlocked: false,
            slots: data.map(s => ({
              id: s.id,
              time: s.slot_time,
              status: (s.status || 'available').toLowerCase()
            }))
          };
          localStorage.setItem('trieye_custom_schedules', JSON.stringify(map));
          return map;
        } else if (error) {
          TrieyeDB.logError('slots', 'SELECT', error);
        }
      } catch (err) {
        console.error('🚨 [Supabase Network Error on getSchedules]:', err);
      }
    }

    try {
      const local = JSON.parse(localStorage.getItem('trieye_custom_schedules'));
      if (local && Object.keys(local).length > 0) return local;
    } catch (e) {}

    // Clean default schedule with all slots available
    const defaultMap = {};
    defaultMap[todayStr] = {
      date: todayStr,
      isFullDayBlocked: false,
      slots: defaultStandardSlots.map(s => ({ time: s, status: 'available' }))
    };
    localStorage.setItem('trieye_custom_schedules', JSON.stringify(defaultMap));
    return defaultMap;
  },

  async saveDaySchedule(dateStr, scheduleObj) {
    try {
      const all = JSON.parse(localStorage.getItem('trieye_custom_schedules')) || {};
      all[dateStr] = scheduleObj;
      localStorage.setItem('trieye_custom_schedules', JSON.stringify(all));
    } catch (e) {}

    const sb = typeof window.getTrieyeSupabase === 'function' ? window.getTrieyeSupabase() : null;
    if (sb && Array.isArray(scheduleObj.slots)) {
      try {
        for (const slot of scheduleObj.slots) {
          const { error } = await sb.from('slots').upsert({
            slot_time: slot.time,
            status: slot.status || 'available'
          }, { onConflict: 'slot_time' });
          if (error) TrieyeDB.logError('slots', 'UPSERT', error);
        }
      } catch (err) {
        console.error('🚨 [Supabase Network Error on saveDaySchedule]:', err);
      }
    }
  },

  // 6. PAYMENTS LEDGER
  async getPayments() {
    const sb = typeof window.getTrieyeSupabase === 'function' ? window.getTrieyeSupabase() : null;
    if (sb) {
      try {
        const { data, error } = await sb.from('payments').select('*').order('created_at', { ascending: false });
        if (error) {
          TrieyeDB.logError('payments', 'SELECT', error);
          return [];
        }
        if (Array.isArray(data)) {
          return data;
        }
      } catch (err) {
        console.error('🚨 [Supabase Network Error on getPayments]:', err);
        return [];
      }
    }
    return [];
  },

  async recordPayment(paymentObj) {
    const sb = typeof window.getTrieyeSupabase === 'function' ? window.getTrieyeSupabase() : null;
    const bookingId = paymentObj.bookingId || paymentObj.booking_id;
    const amount = Number(paymentObj.amount || 0);
    const method = (paymentObj.method || 'CASH').toUpperCase();
    const status = (paymentObj.status || 'PAID').toUpperCase();

    const originalBillAmount = paymentObj.originalBillAmount !== undefined ? Number(paymentObj.originalBillAmount) : null;
    const lessAmount = paymentObj.lessAmount !== undefined ? Number(paymentObj.lessAmount) : 0;
    const finalBillAmount = paymentObj.finalBillAmount !== undefined 
      ? Number(paymentObj.finalBillAmount) 
      : (originalBillAmount !== null ? Math.max(0, originalBillAmount - lessAmount) : amount);
    const discountReason = paymentObj.discountReason || (lessAmount > 0 ? 'Authorized Less Amount' : '');

    const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    let targetBookingUuid = null;
    let targetInvoiceUuid = null;

    if (bookingId && uuidRegex.test(String(bookingId).trim())) {
      targetBookingUuid = String(bookingId).trim();
    }

    const invoiceId = paymentObj.invoiceId;
    const invoiceNumber = paymentObj.invoiceNumber;
    if (invoiceId && uuidRegex.test(String(invoiceId).trim())) {
      targetInvoiceUuid = String(invoiceId).trim();
    }

    // Resolve UUIDs from local storage if bookingId was a reference string or invoice number
    try {
      const localBookings = JSON.parse(localStorage.getItem('trieye_bookings')) || [];
      const matchB = localBookings.find(b => b.id === bookingId || b.invoice_ref === bookingId || b.invoice_number === bookingId || b.invoice_id === bookingId);
      if (matchB) {
        if (!targetBookingUuid && matchB.id && uuidRegex.test(String(matchB.id).trim())) targetBookingUuid = String(matchB.id).trim();
        if (!targetInvoiceUuid && matchB.invoice_id && uuidRegex.test(String(matchB.invoice_id).trim())) targetInvoiceUuid = String(matchB.invoice_id).trim();
      }
      const localInvs = JSON.parse(localStorage.getItem('trieye_invoices')) || [];
      const matchI = localInvs.find(i => i.id === bookingId || i.invoice_number === bookingId || i.booking_id === bookingId);
      if (matchI) {
        if (!targetBookingUuid && matchI.booking_id && uuidRegex.test(String(matchI.booking_id).trim())) targetBookingUuid = String(matchI.booking_id).trim();
        if (!targetInvoiceUuid && matchI.id && uuidRegex.test(String(matchI.id).trim())) targetInvoiceUuid = String(matchI.id).trim();
      }
    } catch (e) {}

    // A booking ID must NEVER be treated as an invoice ID
    if (targetInvoiceUuid && targetBookingUuid && targetInvoiceUuid === targetBookingUuid) {
      targetInvoiceUuid = null;
    }

    // Helper to sync local storage caches and in-memory caches (only called on confirmed success or offline mode)
    const syncLocalPayment = () => {
      try {
        const invStatus = (status === 'PAID' ? 'PAID' : (status === 'PARTIAL' ? 'PARTIAL' : 'UNPAID'));

        const localBookings = JSON.parse(localStorage.getItem('trieye_bookings')) || [];
        const bIdx = localBookings.findIndex(b => 
          b.id === bookingId || 
          (targetBookingUuid && b.id === targetBookingUuid) || 
          b.invoice_ref === bookingId || 
          b.invoice_number === bookingId ||
          (targetInvoiceUuid && b.invoice_id === targetInvoiceUuid)
        );
        if (bIdx >= 0) {
          const b = localBookings[bIdx];
          b.payStatus = status;
          b.payMethod = method;
          b.amount_collected = amount;
          b.amount_paid = amount;
          if (targetInvoiceUuid) b.invoice_id = targetInvoiceUuid;
          if (originalBillAmount !== null && originalBillAmount > 0) b.subtotal = originalBillAmount;
          b.discount = lessAmount;
          b.discount_amount = lessAmount;
          if (discountReason) b.discount_reason = discountReason;
          b.total_amount = finalBillAmount;
          b.grand_total = finalBillAmount;
          b.price = finalBillAmount;
          b.balance_due = Math.max(0, finalBillAmount - amount);
          b.payments = [{ amount, method, status }];
          localBookings[bIdx] = b;
          localStorage.setItem('trieye_bookings', JSON.stringify(localBookings));
        }

        const localInvs = JSON.parse(localStorage.getItem('trieye_invoices')) || [];
        const iIdx = localInvs.findIndex(i => 
          i.id === bookingId || 
          (targetInvoiceUuid && i.id === targetInvoiceUuid) || 
          i.booking_id === bookingId || 
          (targetBookingUuid && i.booking_id === targetBookingUuid) || 
          i.invoice_number === bookingId ||
          (invoiceNumber && i.invoice_number === invoiceNumber)
        );
        if (iIdx >= 0) {
          const inv = localInvs[iIdx];
          if (targetInvoiceUuid) inv.id = targetInvoiceUuid;
          if (targetBookingUuid && !inv.booking_id) inv.booking_id = targetBookingUuid;
          if (originalBillAmount !== null && originalBillAmount > 0) inv.subtotal = originalBillAmount;
          inv.discount = lessAmount;
          inv.discount_amount = lessAmount;
          if (discountReason) inv.discount_reason = discountReason;
          inv.grand_total = finalBillAmount;
          inv.total_amount = finalBillAmount;
          inv.payments = [{ amount, method, status }];
          inv.amount_collected = amount;
          inv.amount_paid = amount;
          inv.balance_due = Math.max(0, finalBillAmount - amount);
          inv.status = invStatus;
          localInvs[iIdx] = inv;
        } else {
          // Synthesize new invoice so it is always present in localInvs
          const matchB = bIdx >= 0 ? localBookings[bIdx] : null;
          const newInv = {
            id: targetInvoiceUuid || ('inv_' + (targetBookingUuid || bookingId)),
            booking_id: targetBookingUuid || bookingId,
            invoice_number: invoiceNumber || (matchB && (matchB.invoice_ref || matchB.invoice_number)) || ('INV-' + String(bookingId).slice(-6).toUpperCase()),
            subtotal: originalBillAmount !== null && originalBillAmount > 0 ? originalBillAmount : (finalBillAmount + lessAmount),
            discount: lessAmount,
            discount_amount: lessAmount,
            discount_reason: discountReason || '',
            grand_total: finalBillAmount,
            total_amount: finalBillAmount,
            status: invStatus,
            amount_collected: amount,
            amount_paid: amount,
            balance_due: Math.max(0, finalBillAmount - amount),
            payments: [{ amount, method, status }],
            created_at: new Date().toISOString()
          };
          localInvs.push(newInv);
        }
        localStorage.setItem('trieye_invoices', JSON.stringify(localInvs));

        if (typeof window !== 'undefined') {
          if (Array.isArray(window._invoicesCache)) {
            const inv = window._invoicesCache.find(i => 
              i.id === bookingId || 
              (targetInvoiceUuid && i.id === targetInvoiceUuid) || 
              i.booking_id === bookingId || 
              (targetBookingUuid && i.booking_id === targetBookingUuid) || 
              i.invoice_number === bookingId
            );
            if (inv) {
              if (targetInvoiceUuid) inv.id = targetInvoiceUuid;
              if (originalBillAmount !== null && originalBillAmount > 0) inv.subtotal = originalBillAmount;
              inv.discount = lessAmount;
              if (discountReason) inv.discount_reason = discountReason;
              inv.grand_total = finalBillAmount;
              inv.total_amount = finalBillAmount;
              inv.payments = [{ amount, method, status }];
              inv.amount_collected = amount;
              inv.amount_paid = amount;
              inv.balance_due = Math.max(0, finalBillAmount - amount);
              inv.status = invStatus;
            }
          }
          if (window.currentInvoiceBooking) {
            const cur = window.currentInvoiceBooking;
            if (
              cur.id === bookingId || 
              (targetBookingUuid && cur.id === targetBookingUuid) || 
              cur.invoice_ref === bookingId || 
              cur.invoice_number === bookingId ||
              (targetInvoiceUuid && cur.invoice_id === targetInvoiceUuid)
            ) {
              cur.payStatus = status;
              cur.payMethod = method;
              cur.amount_collected = amount;
              cur.amount_paid = amount;
              if (targetInvoiceUuid) cur.invoice_id = targetInvoiceUuid;
              if (originalBillAmount !== null && originalBillAmount > 0) cur.subtotal = originalBillAmount;
              cur.discount = lessAmount;
              cur.discount_amount = lessAmount;
              if (discountReason) cur.discount_reason = discountReason;
              cur.total_amount = finalBillAmount;
              cur.grand_total = finalBillAmount;
              cur.price = finalBillAmount;
              cur.balance_due = Math.max(0, finalBillAmount - amount);
              cur.payments = [{ amount, method, status }];
            }
          }
          if (window._historyBookingsMap) {
            Object.values(window._historyBookingsMap).forEach(cur => {
              if (
                cur.id === bookingId || 
                (targetBookingUuid && cur.id === targetBookingUuid) || 
                cur.invoice_ref === bookingId || 
                cur.invoice_number === bookingId ||
                (targetInvoiceUuid && cur.invoice_id === targetInvoiceUuid)
              ) {
                cur.payStatus = status;
                cur.payMethod = method;
                cur.amount_collected = amount;
                cur.amount_paid = amount;
                if (targetInvoiceUuid) cur.invoice_id = targetInvoiceUuid;
                if (originalBillAmount !== null && originalBillAmount > 0) cur.subtotal = originalBillAmount;
                cur.discount = lessAmount;
                cur.discount_amount = lessAmount;
                if (discountReason) cur.discount_reason = discountReason;
                cur.total_amount = finalBillAmount;
                cur.grand_total = finalBillAmount;
                cur.price = finalBillAmount;
                cur.balance_due = Math.max(0, finalBillAmount - amount);
                cur.payments = [{ amount, method, status }];
              }
            });
          }
        }
      } catch (e) {}
    };

    if (sb) {
      try {
        const invStatus = (status === 'PAID' ? 'PAID' : (status === 'PARTIAL' ? 'PARTIAL' : 'UNPAID'));

        // Phase 2: Schema validation and verified entity resolution
        // 1. Verify targetInvoiceUuid if provided: Ensure it references a real invoices.id
        if (targetInvoiceUuid) {
          const { data: invCheck, error: invCheckErr } = await sb
            .from('invoices')
            .select('id, booking_id, customer_id, vehicle_id')
            .eq('id', targetInvoiceUuid)
            .maybeSingle();

          if (!invCheckErr && invCheck && invCheck.id) {
            targetInvoiceUuid = invCheck.id;
            if (invCheck.booking_id && uuidRegex.test(String(invCheck.booking_id))) {
              targetBookingUuid = invCheck.booking_id;
            }
          } else {
            // Not a real invoice row in invoices table
            targetInvoiceUuid = null;
          }
        }

        // 2. Verify targetBookingUuid if provided: Does it exist in bookings or invoices?
        let bookingRow = null;
        if (targetBookingUuid) {
          const { data: bCheck, error: bCheckErr } = await sb
            .from('bookings')
            .select('id, customer_id, vehicle_id, service_id, total_amount, share_token')
            .eq('id', targetBookingUuid)
            .maybeSingle();

          if (!bCheckErr && bCheck && bCheck.id) {
            bookingRow = bCheck;
          } else {
            // Check if targetBookingUuid was actually an offline invoice UUID
            const { data: directInv, error: dInvErr } = await sb
              .from('invoices')
              .select('id, booking_id, customer_id, vehicle_id')
              .eq('id', targetBookingUuid)
              .maybeSingle();

            if (!dInvErr && directInv && directInv.id) {
              targetInvoiceUuid = directInv.id;
              targetBookingUuid = (directInv.booking_id && uuidRegex.test(String(directInv.booking_id))) ? directInv.booking_id : null;
            } else {
              targetBookingUuid = null;
            }
          }
        }

        // 3. If targetBookingUuid is confirmed and no invoice UUID yet: Check if an invoice row exists
        if (targetBookingUuid && !targetInvoiceUuid) {
          const { data: existInv, error: existInvErr } = await sb
            .from('invoices')
            .select('id, invoice_number, booking_id')
            .eq('booking_id', targetBookingUuid)
            .maybeSingle();

          if (!existInvErr && existInv && existInv.id) {
            targetInvoiceUuid = existInv.id;
          }
        }

        // 4. Rule: If a legitimate booking has no invoice yet, create its invoice
        // through the established invoice-creation flow before saving the payment.
        if (targetBookingUuid && !targetInvoiceUuid && bookingRow) {
          try {
            const invInsertObj = {
              booking_id: targetBookingUuid,
              customer_id: bookingRow.customer_id,
              vehicle_id: bookingRow.vehicle_id,
              subtotal: originalBillAmount !== null && originalBillAmount > 0 ? originalBillAmount : (bookingRow.total_amount || finalBillAmount),
              discount: lessAmount,
              grand_total: finalBillAmount,
              status: invStatus
            };
            if (discountReason) invInsertObj.discount_reason = discountReason;

            let { data: newInv, error: newInvErr } = await sb
              .from('invoices')
              .insert(invInsertObj)
              .select('id, invoice_number')
              .single();

            if (newInvErr && newInvErr.message && newInvErr.message.includes('discount_reason')) {
              delete invInsertObj.discount_reason;
              const retryRes = await sb
                .from('invoices')
                .insert(invInsertObj)
                .select('id, invoice_number')
                .single();
              newInv = retryRes.data;
              newInvErr = retryRes.error;
            }

            if (!newInvErr && newInv && newInv.id) {
              targetInvoiceUuid = newInv.id;
              console.log('⚡ [recordPayment] Invoice row created for booking:', targetInvoiceUuid);
            } else if (newInvErr) {
              console.warn('⚠️ [recordPayment] Invoice auto-create notice:', newInvErr.message);
            }
          } catch (e) {
            console.warn('⚠️ [recordPayment] Invoice creation exception:', e);
          }
        }

        // If targetInvoiceUuid is still not a valid UUID, keep it null so payments_invoice_id_fkey is not violated
        if (targetInvoiceUuid && !uuidRegex.test(targetInvoiceUuid)) {
          targetInvoiceUuid = null;
        }

        // Check if neither reference was resolved
        if (!targetBookingUuid && !targetInvoiceUuid) {
          console.error('Save payment failed: Neither a valid booking UUID nor invoice UUID could be resolved for ID:', bookingId);
          return { success: false, error: 'Invalid booking or invoice reference. Please select a valid record.' };
        }

        // 5. Look up existing payment record to UPDATE rather than creating duplicates
        let existingPaymentId = null;
        if (targetInvoiceUuid) {
          const { data: iPayments } = await sb
            .from('payments')
            .select('id, created_at, invoice_id, booking_id, amount, method, status')
            .eq('invoice_id', targetInvoiceUuid)
            .order('created_at', { ascending: false })
            .limit(1);

          if (Array.isArray(iPayments) && iPayments.length > 0) {
            existingPaymentId = iPayments[0].id;
          }
        }

        if (!existingPaymentId && targetBookingUuid) {
          const { data: bPayments } = await sb
            .from('payments')
            .select('id, created_at, invoice_id, booking_id, amount, method, status')
            .eq('booking_id', targetBookingUuid)
            .order('created_at', { ascending: false })
            .limit(1);

          if (Array.isArray(bPayments) && bPayments.length > 0) {
            existingPaymentId = bPayments[0].id;
          }
        }

        // 6. Update existing or insert new payment record
        let persistedPayment = null;
        if (existingPaymentId) {
          const updatePayload = {
            amount: amount,
            method: method,
            status: status,
            paid_at: status === 'PAID' ? new Date().toISOString() : null
          };
          if (targetInvoiceUuid) updatePayload.invoice_id = targetInvoiceUuid;
          if (targetBookingUuid) updatePayload.booking_id = targetBookingUuid;

          const { data, error } = await sb
            .from('payments')
            .update(updatePayload)
            .eq('id', existingPaymentId)
            .select();

          if (error) {
            TrieyeDB.logError('payments', 'UPDATE', error);
            return { success: false, error: error.message };
          }
          persistedPayment = data ? data[0] : null;
        } else {
          const insertPayload = {
            amount: amount,
            method: method,
            status: status,
            paid_at: status === 'PAID' ? new Date().toISOString() : null
          };
          if (targetBookingUuid) insertPayload.booking_id = targetBookingUuid;
          if (targetInvoiceUuid) insertPayload.invoice_id = targetInvoiceUuid;

          const { data, error } = await sb
            .from('payments')
            .insert(insertPayload)
            .select();

          if (error) {
            TrieyeDB.logError('payments', 'INSERT', error);
            return { success: false, error: error.message };
          }
          persistedPayment = data ? data[0] : null;
        }

        // 7. Update invoices table with discount/less amount, subtotal, and grand_total
        if (targetInvoiceUuid) {
          try {
            const invUpdatePayload = {
              status: invStatus,
              discount: lessAmount,
              grand_total: finalBillAmount
            };
            if (originalBillAmount !== null && originalBillAmount > 0) {
              invUpdatePayload.subtotal = originalBillAmount;
            }
            if (discountReason) {
              invUpdatePayload.discount_reason = discountReason;
            }

            let { error: invErr } = await sb.from('invoices').update(invUpdatePayload).eq('id', targetInvoiceUuid);
            if (invErr && invErr.message && invErr.message.includes('discount_reason')) {
              delete invUpdatePayload.discount_reason;
              await sb.from('invoices').update(invUpdatePayload).eq('id', targetInvoiceUuid);
            }
          } catch (e) {
            console.warn('⚠️ [recordPayment invoice update]:', e);
          }
        }

        // 8. Update bookings table with total_amount and discount_amount
        if (targetBookingUuid) {
          try {
            const bUpdatePayload = {
              total_amount: finalBillAmount
            };
            if (lessAmount !== undefined) bUpdatePayload.discount_amount = lessAmount;
            if (discountReason) bUpdatePayload.discount_reason = discountReason;

            let { error: bErr } = await sb.from('bookings').update(bUpdatePayload).eq('id', targetBookingUuid);
            if (bErr && (bErr.code === '42703' || (bErr.message && (bErr.message.includes('discount_amount') || bErr.message.includes('discount_reason'))))) {
              await sb.from('bookings').update({ total_amount: finalBillAmount }).eq('id', targetBookingUuid);
            }
          } catch (e) {
            console.warn('⚠️ [recordPayment booking update]:', e);
          }
        }

        // 9. Persisted write confirmed by database! Now sync local caches & state
        syncLocalPayment();
        return { success: true, payment: persistedPayment };
      } catch (err) {
        console.error('🚨 [Supabase Network Error on recordPayment]:', err);
        return { success: false, error: err.message || 'Payment save network exception' };
      }
    }

    // Offline / unconfigured client fallback
    syncLocalPayment();
    return { success: true, message: 'Saved to local cache (Supabase client not connected)' };
  },

  // 7. REAL-TIME SUBSCRIPTION LISTENER
  subscribeToChanges(onUpdate) {
    const sb = typeof window.getTrieyeSupabase === 'function' ? window.getTrieyeSupabase() : null;
    if (!sb || typeof sb.channel !== 'function') return null;

    try {
      const channel = sb
        .channel('trieye_realtime_sync')
        .on('postgres_changes', { event: '*', schema: 'public', table: 'bookings' }, () => onUpdate('bookings'))
        .on('postgres_changes', { event: '*', schema: 'public', table: 'slots' }, () => onUpdate('slots'))
        .on('postgres_changes', { event: '*', schema: 'public', table: 'bays' }, () => onUpdate('bays'))
        .on('postgres_changes', { event: '*', schema: 'public', table: 'customers' }, () => onUpdate('customers'))
        .on('postgres_changes', { event: '*', schema: 'public', table: 'services' }, () => onUpdate('services'))
        .on('postgres_changes', { event: '*', schema: 'public', table: 'payments' }, () => onUpdate('payments'))
        .subscribe();

      console.log('⚡ [Trieye] Supabase real-time channel established.');
      return channel;
    } catch (err) {
      console.warn('⚠️ [Trieye] Realtime subscription error:', err);
      return null;
    }
  },

  // 8. INVOICES & BILLING (OFFLINE / ONLINE)
  async getInvoices() {
    const sb = typeof window.getTrieyeSupabase === 'function' ? window.getTrieyeSupabase() : null;
    if (sb) {
      try {
        const { data, error } = await sb
          .from('invoices')
          .select(`
            *,
            customers (id, name, phone, email, notes),
            vehicles (id, vehicle_type, reg_number),
            invoice_items (*),
            bookings ( id, payments (id, amount, method, status, created_at) )
          `)
          .order('created_at', { ascending: false })
          .gte('created_at', '2026-09-25T00:00:00Z');

        if (!error && Array.isArray(data) && data.length > 0) {
          return data;
        }
        if (error) {
          TrieyeDB.logError('invoices', 'SELECT', error);
        }
      } catch (err) {
        console.error('🚨 [Supabase Network Error on getInvoices]:', err);
      }
    }
    try {
      const localInvoices = JSON.parse(localStorage.getItem('trieye_invoices')) || [];
      if (Array.isArray(localInvoices) && localInvoices.length > 0) {
        return localInvoices;
      }
    } catch (e) {}
    return [];
  },

  async createInvoice(payload) {
    const sb = typeof window.getTrieyeSupabase === 'function' ? window.getTrieyeSupabase() : null;

    try {
      // Validate & normalize vehicle reg
      if (payload.vehicle) {
        const normReg = this.formatVehicleNumber(payload.vehicle.reg_number);
        if (!this.validateVehicleNumber(normReg)) {
          return {
            success: false,
            error: "Enter vehicle number in TN 01 AB 1234 format"
          };
        }
        payload.vehicle.reg_number = normReg;
      }

      const cleanCustPhone = String(payload.customer.phone || '').replace(/\D/g, '').slice(-10);
      const todayIso = this.getLocalDateIso(new Date());
      const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
      const finalGrandTotal = Number(payload.totals.grand_total !== undefined ? payload.totals.grand_total : (payload.totals.grandTotal || 0));

      let primaryServiceId = (payload.services && payload.services.length > 0) ? payload.services[0].id : null;
      if (!primaryServiceId || !uuidRegex.test(String(primaryServiceId))) {
        primaryServiceId = null;
      }

      let customerId = payload.customer.id || null;
      let vehicleId = payload.vehicle.id || null;
      let bookingId = payload.booking_id || null;
      let bookingShareToken = null;

      // 1. Ensure Customer Exists (Reuse existing customer by phone to avoid duplicates)
      if (sb && !customerId && cleanCustPhone) {
        try {
          const { data: existCust, error: existCustErr } = await sb
            .from('customers')
            .select('id, name, phone')
            .eq('phone', cleanCustPhone)
            .maybeSingle();

          if (!existCustErr && existCust && existCust.id) {
            customerId = existCust.id;
          } else if (!existCustErr) {
            const { data: custData, error: custErr } = await sb
              .from('customers')
              .insert({
                name: payload.customer.name || 'Walk-In Customer',
                phone: cleanCustPhone,
                email: payload.customer.email || null
              })
              .select('id')
              .single();
            if (!custErr && custData) {
              customerId = custData.id;
            }
          }
        } catch (e) {
          console.warn('⚠️ Supabase customer lookup/create skipped:', e);
        }
      }

      // 2. Ensure Vehicle Exists (Reuse existing vehicle by registration number)
      if (sb && !vehicleId && customerId && payload.vehicle.reg_number) {
        try {
          const { data: existVeh, error: existVehErr } = await sb
            .from('vehicles')
            .select('id, vehicle_type, reg_number')
            .eq('reg_number', payload.vehicle.reg_number)
            .maybeSingle();

          if (!existVehErr && existVeh && existVeh.id) {
            vehicleId = existVeh.id;
          } else if (!existVehErr) {
            const { data: vehData, error: vehErr } = await sb
              .from('vehicles')
              .insert({
                customer_id: customerId,
                vehicle_type: payload.vehicle.vehicle_type || 'Car',
                reg_number: payload.vehicle.reg_number || 'TN 01 AB 1234'
              })
              .select('id')
              .single();
            if (!vehErr && vehData) {
              vehicleId = vehData.id;
            }
          }
        } catch (e) {
          console.warn('⚠️ Supabase vehicle lookup/create skipped:', e);
        }
      }

      // 3. Ensure Booking Record exists (Reuse existing booking or create WALK_IN)
      if (sb && !bookingId && customerId && vehicleId) {
        try {
          const { data: bookData, error: bookErr } = await sb
            .from('bookings')
            .insert({
              customer_id: customerId,
              vehicle_id: vehicleId,
              service_id: primaryServiceId,
              booking_date: todayIso,
              status: 'COMPLETED',
              source: 'WALK_IN',
              total_amount: finalGrandTotal
            })
            .select('id, share_token')
            .single();

          if (!bookErr && bookData) {
            bookingId = bookData.id;
            bookingShareToken = bookData.share_token;
          }
        } catch (e) {
          console.warn('⚠️ Supabase booking insert skipped:', e);
        }
      }

      // 4. Safe Unique Invoice Number Generation (under concurrent requests)
      // Query the database for the highest existing invoice sequence for current year
      const currentYear = new Date().getFullYear();
      const prefix = `TR-${currentYear}-`;
      let maxDbSeq = 0;

      if (sb) {
        try {
          const { data: existingInvs, error: invsErr } = await sb
            .from('invoices')
            .select('invoice_number')
            .ilike('invoice_number', `${prefix}%`)
            .order('created_at', { ascending: false })
            .limit(100);

          if (!invsErr && Array.isArray(existingInvs)) {
            existingInvs.forEach(inv => {
              const match = (inv.invoice_number || '').match(/TR-\d{4}-(\d+)/);
              if (match) {
                const num = parseInt(match[1], 10);
                if (!isNaN(num) && num > maxDbSeq) maxDbSeq = num;
              }
            });
          }
        } catch (e) {
          console.warn('⚠️ Could not query max invoice sequence from DB:', e);
        }
      }

      const localSeq = parseInt(localStorage.getItem('trieye_new_inv_seq') || '0', 10);
      let candidateSeq = Math.max(maxDbSeq, localSeq) + 1;

      let invData = null;
      let lastInvErr = null;

      // Authoritative Payment Calculation
      const payAmountVal = Number(
        (payload.payment && payload.payment.amount !== undefined && payload.payment.amount !== null)
          ? payload.payment.amount
          : (payload.totals && payload.totals.amount_collected !== undefined && payload.totals.amount_collected !== null)
            ? payload.totals.amount_collected
            : (payload.totals && payload.totals.amountCollected !== undefined && payload.totals.amountCollected !== null)
              ? payload.totals.amountCollected
              : (payload.totals && payload.totals.payAmt !== undefined && payload.totals.payAmt !== null)
                ? payload.totals.payAmt
                : 0
      );
      let payStatusVal = 'UNPAID';
      if (finalGrandTotal > 0 && payAmountVal >= finalGrandTotal) {
        payStatusVal = 'PAID';
      } else if (payAmountVal > 0 && payAmountVal < finalGrandTotal) {
        payStatusVal = 'PARTIAL';
      } else if (finalGrandTotal === 0 && payAmountVal === 0 && (Number(payload.totals.subtotal || 0) > 0 || Number(payload.totals.discount || 0) > 0)) {
        payStatusVal = 'PAID';
      } else {
        payStatusVal = 'UNPAID';
      }
      const balanceDueVal = Math.max(0, finalGrandTotal - payAmountVal);
      const discountReasonVal = (payload.totals && (payload.totals.discount_reason || payload.totals.discountReason)) || '';
      const taxAmountVal = Number((payload.totals && (payload.totals.tax_amount ?? payload.totals.gst_amount ?? payload.totals.gstAmount)) || 0);
      const applyGstVal = payload.totals && payload.totals.apply_gst !== undefined ? Boolean(payload.totals.apply_gst) : (taxAmountVal > 0);
      const gstRateVal = applyGstVal ? Number((payload.totals && (payload.totals.gst_rate ?? payload.totals.gstRate)) || 0) : 0;
      const gstModeVal = String((payload.totals && (payload.totals.gst_mode ?? payload.totals.gstMode)) || 'EXCLUSIVE').toUpperCase();
      const sgstAmountVal = applyGstVal ? Number((payload.totals && (payload.totals.sgst_amount ?? payload.totals.sgstAmount)) || Math.round(((taxAmountVal / 2) + Number.EPSILON) * 100) / 100) : 0;
      const cgstAmountVal = applyGstVal ? Number((payload.totals && (payload.totals.cgst_amount ?? payload.totals.cgstAmount)) || Math.round(((taxAmountVal - sgstAmountVal) + Number.EPSILON) * 100) / 100) : 0;
      const taxableAmountVal = Number((payload.totals && (payload.totals.taxable_amount ?? payload.totals.taxableAmount)) || Math.max(0, Number(payload.totals.subtotal || 0) - Number(payload.totals.discount || 0)));
      const preRoundTotalVal = Number((payload.totals && (payload.totals.pre_round_total ?? payload.totals.preRoundTotal)) || (applyGstVal && gstModeVal !== 'INCLUSIVE' ? taxableAmountVal + taxAmountVal : taxableAmountVal));
      const roundOffVal = Number((payload.totals && (payload.totals.round_off ?? payload.totals.roundOff)) || 0);

      // Concurrency retry loop if Supabase is connected and booking was created
      if (sb && bookingId) {
        for (let attempt = 0; attempt < 10; attempt++) {
          const seqToTry = candidateSeq + attempt;
          const customInv = `${prefix}${String(seqToTry).padStart(6, '0')}`;
          const invoiceInsertObj = {
            invoice_number: customInv,
            customer_id: customerId,
            vehicle_id: vehicleId,
            booking_id: bookingId,
            subtotal: Number(payload.totals.subtotal || 0),
            discount: Number(payload.totals.discount || 0),
            tax_amount: taxAmountVal,
            grand_total: finalGrandTotal,
            status: payStatusVal
          };
          if (discountReasonVal) {
            invoiceInsertObj.discount_reason = discountReasonVal;
          }

          let { data, error } = await sb
            .from('invoices')
            .insert(invoiceInsertObj)
            .select('id, invoice_number, created_at')
            .single();

          if (error && error.message && (error.message.includes('discount_reason') || error.message.includes('tax_amount'))) {
            if (error.message.includes('discount_reason')) delete invoiceInsertObj.discount_reason;
            if (error.message.includes('tax_amount')) delete invoiceInsertObj.tax_amount;
            const retryRes = await sb
              .from('invoices')
              .insert(invoiceInsertObj)
              .select('id, invoice_number, created_at')
              .single();
            data = retryRes.data;
            error = retryRes.error;
          }

          if (!error && data) {
            invData = data;
            localStorage.setItem('trieye_new_inv_seq', String(seqToTry + 1));
            break;
          }

          lastInvErr = error;
          // If unique constraint violation on invoice_number (code 23505), bump sequence and retry
          if (error && (error.code === '23505' || (error.message && error.message.includes('invoices_invoice_number_key')))) {
            console.warn(`⚠️ Invoice number ${customInv} already exists. Retrying with next sequence...`);
            continue;
          } else {
            break;
          }
        }
      }

      // Fallback local invoice creation if Supabase was unauthenticated / offline / skipped
      if (!invData) {
        const fallbackSeq = candidateSeq;
        const customInv = `${prefix}${String(fallbackSeq).padStart(6, '0')}`;
        localStorage.setItem('trieye_new_inv_seq', String(fallbackSeq + 1));
        const localInvId = 'inv-' + Date.now();
        if (!bookingId) {
          bookingId = 'wb-' + Date.now();
        }
        invData = {
          id: localInvId,
          invoice_number: customInv,
          booking_id: bookingId,
          created_at: new Date().toISOString()
        };
      }

      const invoiceId = invData.id;

      // 5. Create Invoice Items (Services + Upsell / Add-on Products)
      const itemsPayload = [];
      const localItemsPayload = [];

      (payload.services || []).forEach(s => {
        let sid = s.id || null;
        if (!sid || !uuidRegex.test(String(sid))) sid = null;
        const qty = parseInt(s.quantity, 10) || 1;
        const price = Number(s.unit_price || 0);
        const itemObj = {
          invoice_id: invoiceId,
          service_id: sid,
          service_name: s.name || 'Detailing Service',
          quantity: qty,
          unit_price: price,
          total_price: qty * price
        };
        itemsPayload.push(itemObj);
        localItemsPayload.push({
          ...itemObj,
          item_type: 'SERVICE'
        });
      });

      (payload.products || []).forEach(p => {
        const qty = parseInt(p.quantity, 10) || 1;
        const price = Number(p.unit_price || 0);
        const prodName = (p.name || '').trim() || 'Add-on Product';
        const itemObj = {
          invoice_id: invoiceId,
          service_id: null,
          service_name: prodName,
          quantity: qty,
          unit_price: price,
          total_price: qty * price
        };
        itemsPayload.push(itemObj);
        localItemsPayload.push({
          ...itemObj,
          item_type: 'PRODUCT'
        });
      });

      if (sb && !String(invoiceId).startsWith('inv-') && itemsPayload.length > 0) {
        try {
          const { error: itemsErr } = await sb.from('invoice_items').insert(itemsPayload);
          if (itemsErr) console.warn('Invoice items insert warning:', itemsErr);
        } catch (e) {}
      }

      // 6. Create Payment Record (Optional)
      if (payload.payment) {
        const payAmt = Number(payload.payment.amount || 0);
        const payStatus = payload.payment.status || payStatusVal;
        const payPayload = {
          amount: payAmt,
          method: payload.payment.method || 'CASH',
          status: payStatus,
          paid_at: payStatus === 'PAID' ? new Date().toISOString() : null
        };
        if (bookingId && uuidRegex.test(String(bookingId))) payPayload.booking_id = bookingId;
        if (invoiceId && uuidRegex.test(String(invoiceId))) payPayload.invoice_id = invoiceId;

        if (sb && (payPayload.booking_id || payPayload.invoice_id)) {
          try {
            const { error: payErr } = await sb.from('payments').insert(payPayload);
            if (payErr) console.warn("Payment insert warning:", payErr);
          } catch (e) {}
        }
      }

      // 7. Assemble Complete Booking Record for Immediate Dashboard Display
      const svcNames = (payload.services || []).map(s => s.name).join(', ');
      const prodNames = (payload.products || []).map(p => `${p.name} (x${p.quantity || 1})`).join(', ');
      let combinedDesc = svcNames;
      if (svcNames && prodNames) {
        combinedDesc = `${svcNames} + ${prodNames}`;
      } else if (!svcNames && prodNames) {
        combinedDesc = prodNames;
      } else if (!combinedDesc) {
        combinedDesc = 'Walk-In Wash & Detailing';
      }

      const createdBookingRecord = {
        id: bookingId,
        share_token: bookingShareToken,
        invoice_id: invoiceId,
        invoice_ref: invData.invoice_number,
        invoice_number: invData.invoice_number,
        customer_id: customerId,
        vehicle_id: vehicleId,
        service_id: primaryServiceId,
        booking_date: todayIso,
        date: todayIso,
        subtotal: Number(payload.totals.subtotal || 0),
        service_price: Number(payload.totals.subtotal || 0),
        servicePrice: Number(payload.totals.subtotal || 0),
        original_price: Number(payload.totals.subtotal || 0),
        originalPrice: Number(payload.totals.subtotal || 0),
        discount: Number(payload.totals.discount || 0),
        discount_reason: discountReasonVal,
        discountReason: discountReasonVal,
        apply_gst: applyGstVal,
        taxable_amount: taxableAmountVal,
        gst_rate: gstRateVal,
        gst_mode: gstModeVal,
        tax_amount: taxAmountVal,
        gst_amount: taxAmountVal,
        sgst_amount: sgstAmountVal,
        cgst_amount: cgstAmountVal,
        pre_round_total: preRoundTotalVal,
        round_off: roundOffVal,
        total_amount: finalGrandTotal,
        grand_total: finalGrandTotal,
        price: finalGrandTotal,
        amount_collected: payAmountVal,
        amount_paid: payAmountVal,
        balance_due: balanceDueVal,
        status: 'COMPLETED',
        source: 'OFFLINE / WALK-IN',
        name: payload.customer.name || 'Walk-In Customer',
        phone: cleanCustPhone,
        vehicleType: payload.vehicle.vehicle_type || 'Car',
        vehicleModel: payload.vehicle.vehicle_type || 'Car',
        reg: payload.vehicle.reg_number,
        service: combinedDesc,
        services: payload.services || [],
        products: payload.products || [],
        totals: {
          ...payload.totals,
          discount_reason: discountReasonVal,
          discountReason: discountReasonVal,
          amount_collected: payAmountVal,
          balance_due: balanceDueVal
        },
        payStatus: payStatusVal,
        payMethod: (payload.payment && payload.payment.method) || 'Cash',
        created_at: invData.created_at || new Date().toISOString(),
        created: invData.created_at || new Date().toISOString()
      };

      // Synchronize with local storage bookings cache immediately
      try {
        const localBookings = JSON.parse(localStorage.getItem('trieye_bookings')) || [];
        const existingIdx = localBookings.findIndex(b => b.id === bookingId || b.invoice_ref === invData.invoice_number);
        if (existingIdx >= 0) {
          localBookings[existingIdx] = createdBookingRecord;
        } else {
          localBookings.unshift(createdBookingRecord);
        }
        localStorage.setItem('trieye_bookings', JSON.stringify(localBookings));
      } catch (e) {}

      const invFull = {
        id: invoiceId,
        invoice_number: invData.invoice_number,
        booking_id: bookingId,
        created_at: invData.created_at,
        subtotal: Number(payload.totals.subtotal || 0),
        original_price: Number(payload.totals.subtotal || 0),
        services_subtotal: Number(payload.totals.servicesSubtotal || payload.totals.subtotal || 0),
        addon_subtotal: Number(payload.totals.addonSubtotal || 0),
        discount: Number(payload.totals.discount || 0),
        discount_reason: discountReasonVal,
        discountReason: discountReasonVal,
        apply_gst: applyGstVal,
        taxable_amount: taxableAmountVal,
        gst_rate: gstRateVal,
        gst_mode: gstModeVal,
        tax_amount: taxAmountVal,
        gst_amount: taxAmountVal,
        sgst_amount: sgstAmountVal,
        cgst_amount: cgstAmountVal,
        pre_round_total: preRoundTotalVal,
        round_off: roundOffVal,
        grand_total: finalGrandTotal,
        amount_collected: payAmountVal,
        amount_paid: payAmountVal,
        balance_due: balanceDueVal,
        status: payStatusVal,
        customers: { name: payload.customer.name, phone: cleanCustPhone },
        vehicles: { vehicle_type: payload.vehicle.vehicle_type, reg_number: payload.vehicle.reg_number },
        invoice_items: localItemsPayload,
        items: localItemsPayload,
        payments: [{ amount: payAmountVal, method: (payload.payment && payload.payment.method) || 'Cash', status: payStatusVal }]
      };

      // Synchronize with local storage invoices cache
      try {
        const localInvoices = JSON.parse(localStorage.getItem('trieye_invoices')) || [];
        localInvoices.unshift(invFull);
        localStorage.setItem('trieye_invoices', JSON.stringify(localInvoices));
      } catch (e) {}

      // Auto-activate Car or Bike Care Package if invoice contains Monthly Package (and not already called from package purchase)
      try {
        const hasCarPackageItem = (payload.services || []).some(s => {
          const sName = (s.name || '').toLowerCase();
          return sName.includes('monthly car care') || sName.includes('car care pack');
        }) || (localItemsPayload || []).some(it => {
          const sName = (it.service_name || '').toLowerCase();
          return sName.includes('monthly car care') || sName.includes('car care pack');
        });
        if (hasCarPackageItem && !payload._isPackagePurchase) {
          const pkgRes = await this.purchaseMonthlyPackage({
            customer_name: payload.customer.name,
            customer_phone: cleanCustPhone,
            reg_number: payload.vehicle.reg_number,
            vehicle_type: payload.vehicle.vehicle_type,
            vehicle_category: payload.vehicle.vehicle_type,
            price: finalGrandTotal || Number(payload.totals.subtotal || 2499),
            amount_paid: payAmountVal,
            balance_due: balanceDueVal,
            payment_status: payStatusVal,
            payment_method: (payload.payment && payload.payment.method) || 'Cash',
            invoice_id: invoiceId,
            invoice_number: invData.invoice_number,
            _skipInvoiceCreation: true
          });
          if (pkgRes && pkgRes.package) {
            invData.package = pkgRes.package;
          }
        }

        const hasBikePackageItem = (payload.services || []).some(s => {
          const sName = (s.name || '').toLowerCase();
          return sName.includes('monthly bike wash') || sName.includes('bike wash pack') || sName.includes('bike care pack');
        }) || (localItemsPayload || []).some(it => {
          const sName = (it.service_name || '').toLowerCase();
          return sName.includes('monthly bike wash') || sName.includes('bike wash pack') || sName.includes('bike care pack');
        });
        if (hasBikePackageItem && !payload._isPackagePurchase) {
          const bpkgRes = await this.purchaseMonthlyBikePackage({
            customer_name: payload.customer.name,
            customer_phone: cleanCustPhone,
            reg_number: payload.vehicle.reg_number,
            vehicle_type: payload.vehicle.vehicle_type,
            vehicle_category: payload.vehicle.vehicle_type,
            price: finalGrandTotal || Number(payload.totals.subtotal || 500),
            amount_paid: payAmountVal,
            balance_due: balanceDueVal,
            payment_status: payStatusVal,
            payment_method: (payload.payment && payload.payment.method) || 'Cash',
            invoice_id: invoiceId,
            invoice_number: invData.invoice_number,
            _skipInvoiceCreation: true
          });
          if (bpkgRes && bpkgRes.package) {
            invData.package = bpkgRes.package;
          }
        }
      } catch (pkgErr) {
        console.warn('⚠️ Package auto-activation notice:', pkgErr);
      }

      return {
        success: true,
        invoice: Object.assign({}, invData, invFull),
        booking: createdBookingRecord
      };
    } catch (err) {
      console.error('🚨 [TrieyeDB] createInvoice error:', err);
      return { success: false, error: err.message || 'Failed to create invoice.' };
    }
  },

  async getInvoiceById(invoiceId) {
    const sb = typeof window.getTrieyeSupabase === 'function' ? window.getTrieyeSupabase() : null;
    let invRecord = null;
    if (sb) {
      try {
        const { data, error } = await sb
          .from('invoices')
          .select(`
            *,
            customers (id, name, phone, email, notes),
            vehicles (id, vehicle_type, reg_number),
            invoice_items (*),
            payments (id, amount, method, status, paid_at),
            bookings ( id, share_token, payments (id, amount, method, status) )
          `)
          .eq('id', invoiceId)
          .single();
        if (!error && data) {
          invRecord = data;
        }
      } catch (err) {
        console.warn('⚠️ [TrieyeDB] getInvoiceById error from remote, checking local cache:', err);
      }
    }
    if (!invRecord) {
      try {
        const localInvoices = JSON.parse(localStorage.getItem('trieye_invoices')) || [];
        const found = localInvoices.find(i => i.id === invoiceId || i.invoice_number === invoiceId);
        if (found) invRecord = found;
      } catch (e) {}
    }
    if (invRecord) {
      // Reconcile with local booking and invoice cache
      try {
        const localBookings = JSON.parse(localStorage.getItem('trieye_bookings')) || [];
        const localInvs = JSON.parse(localStorage.getItem('trieye_invoices')) || [];
        const matchedBk = localBookings.find(b => b.invoice_id === invRecord.id || b.invoice_ref === invRecord.invoice_number || b.id === invRecord.booking_id);
        const matchedInv = localInvs.find(i => i.id === invRecord.id || i.invoice_number === invRecord.invoice_number);

        if ((!invRecord.invoice_items || invRecord.invoice_items.length === 0) && matchedInv && matchedInv.invoice_items && matchedInv.invoice_items.length > 0) {
          invRecord.invoice_items = matchedInv.invoice_items;
        }
        if (!invRecord.items) {
          invRecord.items = invRecord.invoice_items || [];
        }

        if (invRecord.amount_collected === undefined || invRecord.amount_collected === null) {
          if (matchedBk && matchedBk.amount_collected !== undefined) invRecord.amount_collected = matchedBk.amount_collected;
          else if (matchedInv && matchedInv.amount_collected !== undefined) invRecord.amount_collected = matchedInv.amount_collected;
        }

        const pays = (invRecord.bookings && invRecord.bookings.payments) ? invRecord.bookings.payments : (invRecord.payments || []);
        if ((!pays || pays.length === 0) && matchedBk) {
          if (matchedBk.payments && matchedBk.payments.length > 0) {
            invRecord.payments = matchedBk.payments;
          } else if (matchedBk.payStatus || matchedBk.payment_status) {
            invRecord.payments = [{
              amount: matchedBk.amount_collected !== undefined ? matchedBk.amount_collected : (matchedBk.payStatus === 'PAID' ? invRecord.grand_total : 0),
              status: matchedBk.payStatus || matchedBk.payment_status,
              method: matchedBk.payMethod || 'CASH'
            }];
          }
        }

        const m = this.calculateBillMetrics(invRecord);
        invRecord.status = m.paymentStatus;
        invRecord.payment_status = m.paymentStatus;
        invRecord.payStatus = m.paymentStatus;
        invRecord.amount_collected = m.amountCollected;
        invRecord.balance_due = m.balanceDue;
      } catch (e) {}
      return invRecord;
    }
    return null;
  },

  // 9. STRICT INDIAN VEHICLE REGISTRATION FORMATTER & VALIDATOR (AA 00 AA 0000 format)
  formatVehicleNumber(raw) {
    if (!raw) return '';
    const str = String(raw).toUpperCase().replace(/[^A-Z0-9]/g, '');
    let clean = '';
    for (let i = 0; i < str.length && clean.length < 10; i++) {
      const ch = str[i];
      const pos = clean.length;
      if (pos === 0 || pos === 1) {
        // Positions 1-2: Letters only
        if (/[A-Z]/.test(ch)) clean += ch;
      } else if (pos === 2 || pos === 3) {
        // Positions 3-4: Numbers only
        if (/[0-9]/.test(ch)) clean += ch;
      } else if (pos === 4 || pos === 5) {
        // Positions 5-6: Letters only
        if (/[A-Z]/.test(ch)) clean += ch;
      } else if (pos >= 6 && pos <= 9) {
        // Positions 7-10: Numbers only
        if (/[0-9]/.test(ch)) clean += ch;
      }
    }
    if (clean.length <= 2) return clean;
    if (clean.length <= 4) return clean.slice(0, 2) + ' ' + clean.slice(2);
    if (clean.length <= 6) return clean.slice(0, 2) + ' ' + clean.slice(2, 4) + ' ' + clean.slice(4);
    return clean.slice(0, 2) + ' ' + clean.slice(2, 4) + ' ' + clean.slice(4, 6) + ' ' + clean.slice(6, 10);
  },

  validateVehicleNumber(val) {
    if (!val) return false;
    return /^[A-Z]{2}\s[0-9]{2}\s[A-Z]{2}\s[0-9]{4}$/.test(String(val).trim().toUpperCase());
  },

  normalizeVehicleNumber(raw) {
    if (!raw) return '';
    return this.formatVehicleNumber(raw);
  },

  // Backward compatible aliases
  formatVehicleReg(raw) {
    return this.formatVehicleNumber(raw);
  },

  validateVehicleReg(val) {
    return this.validateVehicleNumber(val);
  },

  normalizeVehicleReg(raw) {
    return this.normalizeVehicleNumber(raw);
  },

  formatVehicleCategory(cat) {
    if (!cat) return '';
    const s = String(cat).trim();
    return s.replace(/\s*\/?\s*4[xX×*]4/gi, '').replace(/\s*4[xX×*]4/gi, '').trim() || s;
  },

  attachVehicleInput(inputEl, errorEl) {
    if (!inputEl) return;
    inputEl.setAttribute('maxlength', '13');
    inputEl.setAttribute('placeholder', 'TN 01 AB 1234');
    inputEl.setAttribute('autocomplete', 'off');
    inputEl.setAttribute('spellcheck', 'false');
    inputEl.style.textTransform = 'uppercase';

    const formatAndUpdate = () => {
      const start = inputEl.selectionStart;
      const oldVal = inputEl.value;
      const formatted = this.formatVehicleNumber(oldVal);
      if (oldVal !== formatted) {
        inputEl.value = formatted;
        if (start !== null && start < oldVal.length) {
          const diff = formatted.length - oldVal.length;
          const newPos = Math.max(0, Math.min(formatted.length, start + diff));
          inputEl.setSelectionRange(newPos, newPos);
        }
      }
      if (errorEl && (errorEl.classList.contains('visible') || errorEl.style.display === 'inline' || errorEl.style.display === 'block')) {
        if (this.validateVehicleNumber(formatted)) {
          errorEl.classList.remove('visible');
          if (errorEl.style.display === 'inline' || errorEl.style.display === 'block') errorEl.style.display = 'none';
          inputEl.classList.remove('is-invalid');
        }
      }
    };

    inputEl.addEventListener('input', formatAndUpdate);

    inputEl.addEventListener('keydown', (e) => {
      if (e.key === 'Backspace' && inputEl.selectionStart === inputEl.selectionEnd) {
        const pos = inputEl.selectionStart;
        if (pos > 0 && inputEl.value[pos - 1] === ' ') {
          e.preventDefault();
          const before = inputEl.value.slice(0, pos - 2);
          const after = inputEl.value.slice(pos);
          inputEl.value = this.formatVehicleNumber(before + after);
          const newPos = Math.max(0, pos - 2);
          inputEl.setSelectionRange(newPos, newPos);
        }
      }
    });

    inputEl.addEventListener('blur', () => {
      if (inputEl.value.trim().length > 0) {
        const formatted = this.formatVehicleNumber(inputEl.value);
        inputEl.value = formatted;
        if (!this.validateVehicleNumber(formatted)) {
          if (errorEl) {
            errorEl.innerText = "Enter vehicle number in TN 01 AB 1234 format";
            errorEl.classList.add('visible');
            if (errorEl.style.display === 'none') errorEl.style.display = 'inline';
          }
          inputEl.classList.add('is-invalid');
        } else {
          if (errorEl) {
            errorEl.classList.remove('visible');
            if (errorEl.style.display === 'inline' || errorEl.style.display === 'block') errorEl.style.display = 'none';
          }
          inputEl.classList.remove('is-invalid');
        }
      }
    });
  },

  // 10. PUBLIC SECURE TRACK BOOKING LOOKUP
  async trackBooking(bookingRefOrVeh, phone) {
    if (!bookingRefOrVeh || !phone) {
      return {
        success: false,
        error: "Please enter both your Vehicle Number and registered Phone Number."
      };
    }

    const rawInput = String(bookingRefOrVeh).trim().toUpperCase();
    const cleanPhone = String(phone).replace(/\D/g, '').slice(-10);

    if (!cleanPhone || cleanPhone.length < 10) {
      return {
        success: false,
        error: "Please enter a valid 10-digit registered phone number."
      };
    }

    const isTriRef = rawInput.startsWith('TRI-') || /^[0-9A-F]{8}$/i.test(rawInput);
    let cleanRef = isTriRef ? rawInput.replace(/^#/, '').replace(/^TRI-/, '') : '';
    let formattedVeh = '';
    let cleanReg = '';
    
    if (isTriRef) {
      cleanRef = rawInput.replace(/^#/, '').replace(/^TRI-/, '');
    } else {
      formattedVeh = this.formatVehicleNumber(rawInput);
      cleanReg = formattedVeh.replace(/[^A-Z0-9]/g, '');
      if (!cleanReg) {
        return {
          success: false,
          error: "Enter vehicle number in TN 01 AB 1234 format"
        };
      }
    }

    const sb = typeof window.getTrieyeSupabase === 'function' ? window.getTrieyeSupabase() : null;

    // 1. SUPABASE SECURE RPC LOOKUP (SECURITY DEFINER)
    if (sb) {
      try {
        console.log('⚡ [TrieyeDB] Calling RPC track_vehicle_bookings...');
        const { data: rpcData, error: rpcError } = await sb.rpc('track_vehicle_bookings', {
          p_reg_number: formattedVeh || rawInput,
          p_phone: cleanPhone
        });

        if (rpcError) {
          console.warn('⚠️ [Supabase RPC track_vehicle_bookings error]:', rpcError.message);
          // If RPC returned an intentional error message, log it
        } else if (rpcData && typeof rpcData === 'object') {
          if (rpcData.success) {
            const rawHistory = Array.isArray(rpcData.history) ? rpcData.history : [];
            const formattedHistory = rawHistory.map(item => this._formatTrackBookingItem(item, rpcData));
            const latestBooking = formattedHistory.length > 0 ? formattedHistory[0] : this._formatTrackBookingItem(rpcData.booking, rpcData);

            return {
              success: true,
              customer_name: rpcData.customer_name || (latestBooking && latestBooking.customer_name) || 'Valued Customer',
              vehicle_type: rpcData.vehicle_type || (latestBooking && latestBooking.vehicleType) || 'Car',
              reg_number: rpcData.reg_number || (latestBooking && latestBooking.reg) || formattedVeh,
              total_visits: rpcData.total_visits || formattedHistory.length,
              booking: latestBooking,
              history: formattedHistory
            };
          } else if (rpcData.error) {
            return {
              success: false,
              error: rpcData.error
            };
          }
        }
      } catch (err) {
        console.warn('⚠️ [TrieyeDB RPC network exception]:', err);
      }
    }

    // 2. LOCAL CACHE FALLBACK (Supports offline mode, multi-visit history, multi-vehicle isolation)
    try {
      const localBookings = JSON.parse(localStorage.getItem('trieye_bookings')) || [];
      const localInvoices = JSON.parse(localStorage.getItem('trieye_invoices')) || [];

      // Filter bookings matching THIS customer's phone AND THIS specific vehicle
      const matchingVisits = localBookings.filter(b => {
        const custPhone = String(b.phone || (b.customers && b.customers.phone) || '').replace(/\D/g, '').slice(-10);
        const phoneMatches = custPhone === cleanPhone;
        if (!phoneMatches) return false;

        const bRef = String(b.invoice_ref || b.id || '').toUpperCase().replace(/^TRI-/, '');
        const refMatches = cleanRef && (bRef.startsWith(cleanRef) || cleanRef.startsWith(bRef) || (b.id && String(b.id).toUpperCase().replace(/^TRI-/, '').startsWith(cleanRef)));

        const vReg = String(b.reg || (b.vehicles && b.vehicles.reg_number) || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
        const regMatches = cleanReg && vReg && (vReg === cleanReg || vReg.includes(cleanReg) || cleanReg.includes(vReg));

        return refMatches || regMatches;
      });

      if (matchingVisits.length > 0) {
        // Sort visits newest to oldest (by date then created)
        matchingVisits.sort((a, b) => {
          const dateA = a.booking_date || a.date || a.created_at || a.created || '';
          const dateB = b.booking_date || b.date || b.created_at || b.created || '';
          return dateB.localeCompare(dateA);
        });

        // Format all visits for this vehicle
        const history = matchingVisits.map(m => {
          // Check if an invoice is linked to this visit
          const linkedInv = localInvoices.find(inv => 
            (inv.booking_id && (inv.booking_id === m.id || inv.booking_id === m.booking_id)) ||
            (inv.invoice_number && inv.invoice_number === m.invoice_ref)
          );
          if (linkedInv) {
            m.has_invoice = true;
            m.invoice_status = linkedInv.status || 'ISSUED';
          }
          return this._formatTrackBookingItem(m);
        });

        const latest = history[0];

        return {
          success: true,
          customer_name: latest.customer_name || 'Valued Customer',
          vehicle_type: latest.vehicleType || 'Car',
          reg_number: latest.reg || formattedVeh,
          total_visits: history.length,
          booking: latest,
          history: history
        };
      }

      // Check if phone exists but with a different vehicle (so we give a clean informative error without leaking details)
      const phoneExists = localBookings.some(b => {
        const p = String(b.phone || (b.customers && b.customers.phone) || '').replace(/\D/g, '').slice(-10);
        return p === cleanPhone;
      });

      if (phoneExists && cleanReg) {
        return {
          success: false,
          error: `No bookings found for vehicle ${formattedVeh || cleanReg} under phone ending in ${cleanPhone.slice(-4)}.`
        };
      }
    } catch (e) {
      console.error('🚨 [Local Track Booking Error]:', e);
    }

    return {
      success: false,
      error: "We couldn't find a booking matching those details. Please check your vehicle number and registered phone number."
    };
  },

  _formatTrackBookingItem(b, parentContext = {}) {
    if (!b) return null;
    const cust = b.customers || {};
    const veh = b.vehicles || {};
    const svc = b.services || {};
    const slot = b.slots || {};

    const shortRef = b.booking_ref || (b.id && String(b.id).length > 8 ? `TRI-${String(b.id).substring(0, 8).toUpperCase()}` : (b.id || b.invoice_ref || 'TRI-BOOKING'));
    const totalAmt = Number(b.price !== undefined ? b.price : (b.total_amount !== undefined ? b.total_amount : (svc.base_price || 0)));

    let normStatus = String(b.status || 'CONFIRMED').toUpperCase().trim();
    if (normStatus === 'CANCELED' || normStatus === 'CANCEL') normStatus = 'CANCELLED';
    if (normStatus === 'DONE' || normStatus === 'FINISHED') normStatus = 'COMPLETED';

    const bDate = b.booking_date || b.date || '';
    // Do not invent booking times if no slot was assigned
    const rawTime = b.booking_time || b.slot || (slot && slot.slot_time) || null;
    const bTime = (rawTime && rawTime !== 'Standard Slot' && rawTime !== '10:00 AM') ? rawTime : (rawTime === 'Standard Slot' ? null : rawTime);

    const hasInvoice = Boolean(b.has_invoice || b.invoice_number || b.invoice_id || b.invoice_ref);
    const shareToken = b.share_token || null;

    return {
      booking_id: b.id || b.booking_id || shortRef,
      booking_ref: shortRef,
      customer_name: b.customer_name || b.name || cust.name || parentContext.customer_name || 'Valued Customer',
      phone: b.phone || cust.phone || '',
      service: b.service || svc.name || 'Detailing Service',
      vehicleType: b.vehicleType || veh.vehicle_type || parentContext.vehicle_type || 'Car',
      reg: b.reg || veh.reg_number || parentContext.reg_number || 'TN 01 AB 1234',
      booking_date: bDate,
      booking_time: bTime, // null if no slot was assigned
      price: totalAmt,
      status: normStatus,
      created_at: b.created_at || b.created || new Date().toISOString(),
      has_invoice: hasInvoice,
      invoice_status: b.invoice_status || (hasInvoice ? 'ISSUED' : 'PENDING'),
      share_token: shareToken
    };
  },

  _formatTrackBookingResult(b) {
    return this._formatTrackBookingItem(b);
  },

  // ==========================================
  // 11. MONTHLY CAR & BIKE CARE PACKAGES & REDEMPTIONS (NO QR CODE)
  // ==========================================
  getPackagePriceByCategory(category) {
    const cat = String(category || '').toLowerCase();
    if (cat.includes('scooter')) return 400;
    if (cat.includes('tourer')) return 600;
    if (cat.includes('bike')) return 500;
    if (cat.includes('small') || cat.includes('hatch')) return 2499;
    if (cat.includes('suv') || cat.includes('4x4')) return 2799;
    return 2699; // Medium Car / Sedan default
  },

  getBikePackagePriceByCategory(category) {
    const cat = String(category || '').toLowerCase();
    if (cat.includes('scooter')) return 400;
    if (cat.includes('tourer')) return 600;
    return 500; // Commuter Bike default
  },

  getBikePackagePlan(category) {
    const cat = String(category || '').toLowerCase();
    if (cat.includes('scooter')) {
      return { category: 'Scooter', normalPrice: 150, packagePrice: 400, savings: 50, washes: 3 };
    }
    if (cat.includes('tourer')) {
      return { category: 'Tourer Bike', normalPrice: 250, packagePrice: 600, savings: 150, washes: 3 };
    }
    return { category: 'Commuter Bike', normalPrice: 200, packagePrice: 500, savings: 100, washes: 3 };
  },

  async getPackages() {
    let packages = [];
    try {
      const stored = localStorage.getItem('trieye_car_care_packages');
      if (stored) {
        packages = JSON.parse(stored) || [];
      }
    } catch (e) {
      packages = [];
    }

    let allCustMap = {};
    try {
      if (typeof this.getCustomers === 'function') {
        allCustMap = await this.getCustomers() || {};
      }
    } catch (e) {}
    if (!allCustMap || Object.keys(allCustMap).length === 0) {
      try {
        allCustMap = JSON.parse(localStorage.getItem('trieye_customers')) || {};
      } catch (e) {}
    }

    const sb = typeof window.getTrieyeSupabase === 'function' ? window.getTrieyeSupabase() : null;
    let invoices = [];
    if (sb) {
      try {
        // 1. Try direct public.packages query from Supabase with customers relation
        let dbData = null;
        let dbErr = null;
        try {
          const res = await sb
            .from('packages')
            .select(`
              *,
              customers (id, name, phone, email)
            `)
            .order('created_at', { ascending: false });
          dbData = res.data;
          dbErr = res.error;
        } catch (errRel) {
          dbErr = errRel;
        }

        if (dbErr || !dbData) {
          const res2 = await sb.from('packages').select('*').order('created_at', { ascending: false });
          dbData = res2.data;
          dbErr = res2.error;
        }

        if (!dbErr && Array.isArray(dbData) && dbData.length > 0) {
          const map = {};
          packages.forEach(p => { if (p) map[p.package_id || p.id] = p; });
          dbData.forEach(p => {
            const rawRelCust = p.customers;
            const relCust = Array.isArray(rawRelCust) ? (rawRelCust[0] || {}) : (rawRelCust || {});
            p.customer_name = p.customer_name || relCust.name || '';
            p.customer_phone = p.customer_phone || relCust.phone || '';
            p.customer_id = p.customer_id || relCust.id || null;

            const rem = {
              complete: Number(p.complete_wash !== undefined ? p.complete_wash : 1),
              basic: Number(p.basic_wash !== undefined ? p.basic_wash : 1),
              outer_foam: Number(p.outer_foam_wash !== undefined ? p.outer_foam_wash : 4)
            };
            rem.total = rem.complete + rem.basic + rem.outer_foam;
            p.remaining_washes = rem;
            p.initial_washes = {
              complete: Number(p.initial_complete || 1),
              basic: Number(p.initial_basic || 1),
              outer_foam: Number(p.initial_outer_foam || 4),
              total: 6
            };
            const pKey = p.package_id || p.id;
            map[pKey] = Object.assign({}, map[pKey] || {}, p);
          });
          packages = Object.values(map);
        }
      } catch (e) {}

      // 2. Reconcile from invoices in Supabase (if packages table was empty or not yet created)
      try {
        if (typeof this.getInvoices === 'function') {
          invoices = await this.getInvoices();
        }
        if (Array.isArray(invoices) && invoices.length > 0) {
          invoices.forEach(inv => {
            const items = inv.invoice_items || inv.items || [];
            const isCarPkgInv = items.some(it => {
              const sName = String(it.service_name || '').toLowerCase();
              return sName.includes('monthly car care') || sName.includes('car care pack');
            });
            const isBikePkgInv = items.some(it => {
              const sName = String(it.service_name || '').toLowerCase();
              return sName.includes('monthly bike wash') || sName.includes('bike wash pack') || sName.includes('bike care pack');
            });

            if (isCarPkgInv || isBikePkgInv) {
              const invNum = inv.invoice_number || '';
              const rawCust = inv.customers;
              const cust = Array.isArray(rawCust) ? (rawCust[0] || {}) : (rawCust || {});
              const rawVeh = inv.vehicles;
              const veh = Array.isArray(rawVeh) ? (rawVeh[0] || {}) : (rawVeh || {});
              const cleanPhone = String(cust.phone || inv.customer_phone || '').replace(/\D/g, '').slice(-10);
              const reg = veh.reg_number || inv.reg_number || '';
              const invoiceCustName = (cust.name || inv.customer_name || '').trim();
              
              let pkgCode = '';
              if (isBikePkgInv) {
                const pkgItem = items.find(it => String(it.service_name || '').toLowerCase().includes('bike'));
                if (pkgItem && pkgItem.description) {
                  const match = pkgItem.description.match(/TRI-BPKG-[A-Z0-9_-]+/i) || pkgItem.description.match(/TRI-PKG-[A-Z0-9_-]+/i);
                  if (match) pkgCode = match[0];
                }
                if (!pkgCode) {
                  const numOnly = invNum.replace(/\D/g, '').slice(-6) || '20491';
                  pkgCode = `TRI-BPKG-${numOnly}`;
                }
              } else {
                const pkgItem = items.find(it => String(it.service_name || '').toLowerCase().includes('car care'));
                if (pkgItem && pkgItem.description) {
                  const match = pkgItem.description.match(/TRI-PKG-[A-Z0-9_-]+/i);
                  if (match) pkgCode = match[0];
                }
                if (!pkgCode) {
                  const numOnly = invNum.replace(/\D/g, '').slice(-6) || '10492';
                  pkgCode = `TRI-PKG-${numOnly}`;
                }
              }

              // Check if already in packages array
              const existing = packages.find(p => 
                (p.invoice_id && p.invoice_id === inv.id) || 
                (p.package_id && p.package_id === pkgCode) ||
                (p.invoice_number && p.invoice_number === invNum)
              );

              const priceVal = Number(inv.grand_total || inv.subtotal || (isBikePkgInv ? 500 : 2699));
              const pDate = (inv.created_at || '').slice(0, 10) || this.getLocalDateIso(new Date());
              const expObj = new Date(pDate);
              expObj.setDate(expObj.getDate() + 30);
              const eDate = this.getLocalDateIso(expObj);
              const vCategory = this.formatVehicleCategory(veh.vehicle_type || inv.vehicle_type || (isBikePkgInv ? 'Commuter Bike' : 'Medium Car'));

              if (!existing) {
                const synPkg = {
                  id: (isBikePkgInv ? 'bpkg_' : 'pkg_') + (inv.id || Date.now()),
                  package_id: pkgCode,
                  package_name: isBikePkgInv ? 'TRIEYE Monthly Bike Wash Pack' : 'TRIEYE Monthly Car Care Pack',
                  package_type: isBikePkgInv ? 'BIKE' : 'CAR',
                  customer_id: inv.customer_id || cust.id || null,
                  customer_name: invoiceCustName || 'Name not available',
                  customer_phone: cleanPhone,
                  vehicle_id: inv.vehicle_id || veh.id || null,
                  reg_number: reg,
                  vehicle_type: vCategory,
                  vehicle_category: vCategory,
                  purchase_date: pDate,
                  expiry_date: eDate,
                  price: priceVal,
                  amount_paid: Number(inv.amount_collected || (inv.status === 'PAID' ? priceVal : 0)),
                  balance_due: Number(inv.balance_due || 0),
                  payment_status: (inv.status || 'PAID').toUpperCase(),
                  payment_method: inv.payment_method || 'UPI',
                  invoice_id: inv.id,
                  invoice_number: invNum,
                  share_token: inv.share_token || (inv.bookings && inv.bookings.share_token) || '',
                  initial_washes: isBikePkgInv ? { bike_wash: 3, total: 3 } : { complete: 1, basic: 1, outer_foam: 4, total: 6 },
                  remaining_washes: isBikePkgInv ? { bike_wash: 3, total: 3 } : { complete: 1, basic: 1, outer_foam: 4, total: 6 },
                  redemptions_count: 0,
                  status: 'ACTIVE',
                  created_at: inv.created_at || new Date().toISOString(),
                  updated_at: inv.created_at || new Date().toISOString()
                };
                packages.push(synPkg);
              } else {
                if (isBikePkgInv) {
                  existing.package_type = 'BIKE';
                  existing.package_name = existing.package_name || 'TRIEYE Monthly Bike Wash Pack';
                  if (!existing.initial_washes || existing.initial_washes.total !== 3) {
                    existing.initial_washes = { bike_wash: 3, total: 3 };
                  }
                } else {
                  if (!existing.initial_washes || existing.initial_washes.total !== 6) {
                    existing.initial_washes = { complete: 1, basic: 1, outer_foam: 4, total: 6 };
                  }
                }
                existing.invoice_number = existing.invoice_number || invNum;
                existing.invoice_id = existing.invoice_id || inv.id;
                existing.vehicle_category = existing.vehicle_category || vCategory;
                if (invoiceCustName && (!existing.customer_name || existing.customer_name === 'Valued Customer' || existing.customer_name === 'Customer' || existing.customer_name === 'Name not available')) {
                  existing.customer_name = invoiceCustName;
                }
                if (cleanPhone && !existing.customer_phone) {
                  existing.customer_phone = cleanPhone;
                }
                if (!existing.customer_id && (inv.customer_id || cust.id)) {
                  existing.customer_id = inv.customer_id || cust.id;
                }
              }
            }
          });
        }
      } catch (e) {}
    }

    // 3. Reconcile wash deductions from redemptions
    let allRedemptions = [];
    try {
      allRedemptions = JSON.parse(localStorage.getItem('trieye_package_redemptions')) || [];
    } catch (e) {}

    const todayStr = this.getLocalDateIso(new Date());

    packages.forEach(pkg => {
      // Reconcile and resolve actual customer names across all packages
      const cleanP = String(pkg.customer_phone || '').replace(/\D/g, '').slice(-10);
      let cName = (pkg.customer_name || '').trim();
      const isMissingOrGeneric = !cName || 
        cName.toLowerCase() === 'customer' || 
        cName.toLowerCase() === 'valued customer' || 
        cName.toLowerCase() === 'walk-in customer' ||
        cName.toLowerCase() === 'name not available';

      if (isMissingOrGeneric) {
        // Match from customer CRM map by phone
        if (cleanP && allCustMap[cleanP] && allCustMap[cleanP].name && allCustMap[cleanP].name.trim()) {
          cName = allCustMap[cleanP].name.trim();
        }
        // Match from customer CRM map by customer_id
        if ((!cName || isMissingOrGeneric) && pkg.customer_id && allCustMap) {
          const matchCust = Object.values(allCustMap).find(c => c && c.id === pkg.customer_id);
          if (matchCust && matchCust.name && matchCust.name.trim()) {
            cName = matchCust.name.trim();
          }
        }
        // Match from invoices list
        if ((!cName || isMissingOrGeneric) && Array.isArray(invoices)) {
          const matchInv = invoices.find(i => 
            (pkg.invoice_id && i.id === pkg.invoice_id) || 
            (pkg.invoice_number && i.invoice_number === pkg.invoice_number)
          );
          if (matchInv) {
            const rawC = matchInv.customers;
            const cObj = Array.isArray(rawC) ? (rawC[0] || {}) : (rawC || {});
            cName = (cObj.name || matchInv.customer_name || '').trim();
          }
        }
      }

      // Check if cName is still generic or empty
      if (!cName || 
          cName.toLowerCase() === 'customer' || 
          cName.toLowerCase() === 'valued customer' || 
          cName.toLowerCase() === 'walk-in customer') {
        pkg.customer_name = 'Name not available';
      } else {
        pkg.customer_name = cName;
      }

      const isBike = (pkg.package_type === 'BIKE') || 
                     String(pkg.package_name || '').toLowerCase().includes('bike') ||
                     String(pkg.package_id || '').startsWith('TRI-BPKG-');

      if (isBike) {
        pkg.package_type = 'BIKE';
        pkg.package_name = pkg.package_name || 'TRIEYE Monthly Bike Wash Pack';
        if (!pkg.remaining_washes || !pkg.initial_washes || pkg.initial_washes.total !== 3) {
          pkg.initial_washes = { bike_wash: 3, total: 3 };
          const bRem = Number(pkg.bike_wash !== undefined ? pkg.bike_wash : (pkg.basic_wash !== undefined && pkg.basic_wash <= 3 ? pkg.basic_wash : 3));
          pkg.remaining_washes = {
            bike_wash: bRem,
            total: bRem
          };
        }

        const pkgRedemptions = allRedemptions.filter(r => 
          (r.package_id && r.package_id === pkg.id) ||
          (r.package_code && r.package_code === pkg.package_id)
        );

        if (pkgRedemptions.length > 0) {
          pkg.redemptions_count = pkgRedemptions.length;
          const latestRdm = pkgRedemptions[0];
          if (latestRdm && latestRdm.balance_snapshot) {
            const snapRem = Number(latestRdm.balance_snapshot.bike_wash !== undefined ? latestRdm.balance_snapshot.bike_wash : (latestRdm.balance_snapshot.total !== undefined ? latestRdm.balance_snapshot.total : pkg.remaining_washes.bike_wash));
            pkg.remaining_washes.bike_wash = snapRem;
            pkg.remaining_washes.total = snapRem;
          }
        }

        const totalLeft = Number(pkg.remaining_washes.bike_wash) || 0;
        pkg.remaining_washes.total = totalLeft;

        const isExpired = pkg.expiry_date && pkg.expiry_date < todayStr;
        if (isExpired) {
          pkg.status = 'EXPIRED';
        } else if (totalLeft <= 0) {
          pkg.status = 'EXHAUSTED';
        } else {
          pkg.status = 'ACTIVE';
        }
      } else {
        // Ensure remaining_washes object exists with 6 total entitlement for cars
        if (!pkg.remaining_washes || pkg.initial_washes?.total !== 6) {
          pkg.initial_washes = { complete: 1, basic: 1, outer_foam: 4, total: 6 };
          pkg.remaining_washes = {
            complete: Number(pkg.complete_wash !== undefined ? pkg.complete_wash : 1),
            basic: Number(pkg.basic_wash !== undefined ? pkg.basic_wash : 1),
            outer_foam: Number(pkg.outer_foam_wash !== undefined ? pkg.outer_foam_wash : 4),
            total: 6
          };
        }

        // Check redemptions recorded for this package
        const pkgRedemptions = allRedemptions.filter(r => 
          (r.package_id && r.package_id === pkg.id) ||
          (r.package_code && r.package_code === pkg.package_id)
        );

        if (pkgRedemptions.length > 0) {
          pkg.redemptions_count = pkgRedemptions.length;
          const latestRdm = pkgRedemptions[0];
          if (latestRdm && latestRdm.balance_snapshot) {
            pkg.remaining_washes.complete = Number(latestRdm.balance_snapshot.complete ?? pkg.remaining_washes.complete);
            pkg.remaining_washes.basic = Number(latestRdm.balance_snapshot.basic ?? pkg.remaining_washes.basic);
            pkg.remaining_washes.outer_foam = Number(latestRdm.balance_snapshot.outer_foam ?? pkg.remaining_washes.outer_foam);
          }
        }

        const totalLeft = (Number(pkg.remaining_washes.complete) || 0) + 
                          (Number(pkg.remaining_washes.basic) || 0) + 
                          (Number(pkg.remaining_washes.outer_foam) || 0);

        pkg.remaining_washes.total = totalLeft;

        const isExpired = pkg.expiry_date && pkg.expiry_date < todayStr;
        if (isExpired) {
          pkg.status = 'EXPIRED';
        } else if (totalLeft <= 0) {
          pkg.status = 'EXHAUSTED';
        } else {
          pkg.status = 'ACTIVE';
        }
      }
    });

    try {
      localStorage.setItem('trieye_car_care_packages', JSON.stringify(packages));
    } catch (e) {}

    return packages;
  },

  async getPackageById(idOrCode) {
    if (!idOrCode) return null;
    const packages = await this.getPackages();
    const clean = String(idOrCode).trim().toUpperCase();
    return packages.find(p => 
      (p.id && String(p.id).toUpperCase() === clean) ||
      (p.package_id && String(p.package_id).toUpperCase() === clean)
    ) || null;
  },

  async getCarPackages() {
    const packages = await this.getPackages();
    return packages.filter(p => p && p.package_type !== 'BIKE' && !String(p.package_name || '').toLowerCase().includes('bike') && !String(p.package_id || '').startsWith('TRI-BPKG-'));
  },

  async getBikePackages() {
    const packages = await this.getPackages();
    return packages.filter(p => p && (p.package_type === 'BIKE' || String(p.package_name || '').toLowerCase().includes('bike') || String(p.package_id || '').startsWith('TRI-BPKG-')));
  },

  async searchCarPackages(query) {
    const packages = await this.getCarPackages();
    if (!query || !String(query).trim()) return packages;

    const q = String(query).trim().toUpperCase();
    const cleanPhone = q.replace(/\D/g, '').slice(-10);
    const cleanReg = q.replace(/[^A-Z0-9]/g, '');

    return packages.filter(p => {
      const pId = String(p.package_id || p.id || '').toUpperCase();
      if (pId.includes(q)) return true;

      const pPhone = String(p.customer_phone || p.phone || '').replace(/\D/g, '').slice(-10);
      if (cleanPhone && cleanPhone.length >= 4 && pPhone.includes(cleanPhone)) return true;

      const pReg = String(p.reg_number || p.reg || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
      if (cleanReg && cleanReg.length >= 3 && pReg.includes(cleanReg)) return true;

      const pName = String(p.customer_name || p.name || '').toUpperCase();
      if (pName.includes(q)) return true;

      return false;
    });
  },

  async searchBikePackages(query) {
    const packages = await this.getBikePackages();
    if (!query || !String(query).trim()) return packages;

    const q = String(query).trim().toUpperCase();
    const cleanPhone = q.replace(/\D/g, '').slice(-10);
    const cleanReg = q.replace(/[^A-Z0-9]/g, '');

    return packages.filter(p => {
      const pId = String(p.package_id || p.id || '').toUpperCase();
      if (pId.includes(q)) return true;

      const pPhone = String(p.customer_phone || p.phone || '').replace(/\D/g, '').slice(-10);
      if (cleanPhone && cleanPhone.length >= 4 && pPhone.includes(cleanPhone)) return true;

      const pReg = String(p.reg_number || p.reg || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
      if (cleanReg && cleanReg.length >= 3 && pReg.includes(cleanReg)) return true;

      const pName = String(p.customer_name || p.name || '').toUpperCase();
      if (pName.includes(q)) return true;

      return false;
    });
  },

  async purchaseMonthlyPackage(payload) {
    if (!payload) return { success: false, error: 'Package payload required.' };

    const name = String(payload.customer_name || payload.name || '').trim();
    const phone = String(payload.customer_phone || payload.phone || '').replace(/\D/g, '').slice(-10);
    const rawReg = String(payload.reg_number || payload.reg || '').trim();
    const vCategory = this.formatVehicleCategory(payload.vehicle_category || payload.vehicle_type || 'Medium Car');

    if (!name) return { success: false, error: 'Customer name is required.' };
    if (!phone || phone.length < 10) return { success: false, error: 'A valid 10-digit mobile number is required.' };
    if (!rawReg) return { success: false, error: 'Vehicle registration number is required.' };

    const normReg = this.formatVehicleNumber(rawReg);
    if (!this.validateVehicleNumber(normReg)) {
      return { success: false, error: 'Enter vehicle number in TN 01 AB 1234 format.' };
    }

    const pkgNum = Math.floor(100000 + Math.random() * 900000);
    const packageId = payload.package_id || `TRI-PKG-${pkgNum}`;
    const price = Number(payload.price || this.getPackagePriceByCategory(vCategory));
    const amountPaid = Number(payload.amount_paid !== undefined ? payload.amount_paid : (payload.amount_collected !== undefined ? payload.amount_collected : price));
    const balanceDue = Math.max(0, price - amountPaid);
    const payMethod = payload.payment_method || 'UPI';
    const payStatus = balanceDue === 0 ? 'PAID' : (amountPaid > 0 ? 'PARTIAL' : 'UNPAID');

    const purchaseDate = payload.purchase_date || this.getLocalDateIso(new Date());
    let expiryDate = payload.expiry_date;
    if (!expiryDate) {
      const exp = new Date(purchaseDate);
      exp.setDate(exp.getDate() + 30);
      expiryDate = this.getLocalDateIso(exp);
    }

    // Official Entitlements: Complete: 1, Basic: 1, Outer Foam: 4 (Total: 6)
    const initialWashes = {
      complete: 1,
      basic: 1,
      outer_foam: 4,
      total: 6
    };
    const remainingWashes = Object.assign({}, initialWashes);

    // 1. Create real purchase invoice using the existing billing system
    let createdInv = {};
    if (payload._skipInvoiceCreation) {
      createdInv = {
        id: payload.invoice_id,
        invoice_number: payload.invoice_number
      };
    } else {
      const invoicePayload = {
        _isPackagePurchase: true,
        customer: {
          id: payload.customer_id || null,
          name: name,
          phone: phone,
          email: payload.customer_email || null
        },
        vehicle: {
          id: payload.vehicle_id || null,
          reg_number: normReg,
          vehicle_type: vCategory
        },
        services: [
          {
            id: 'trieye-pkg-monthly-car-care',
            name: 'TRIEYE Monthly Car Care Pack',
            description: `30-Day Package (1 Complete Wash + 1 Basic Wash + 4 Outer Foam Washes) — Package ID: ${packageId}`,
            price: price,
            quantity: 1
          }
        ],
        products: [],
        totals: {
          subtotal: price,
          discount: 0,
          grand_total: price,
          grandTotal: price,
          amount_collected: amountPaid,
          amountCollected: amountPaid,
          balance_due: balanceDue,
          balanceDue: balanceDue,
          discount_reason: ''
        },
        payment: {
          method: payMethod,
          amount: amountPaid,
          status: payStatus
        }
      };

      const invoiceRes = await this.createInvoice(invoicePayload);
      if (!invoiceRes || !invoiceRes.success) {
        return { success: false, error: (invoiceRes && invoiceRes.error) || 'Failed to generate invoice for package.' };
      }
      createdInv = invoiceRes.invoice || {};
    }

    // 2. Build full package record
    const newPackage = {
      id: 'pkg_' + Date.now() + '_' + Math.floor(Math.random() * 10000),
      package_id: packageId,
      package_name: 'TRIEYE Monthly Car Care Pack',
      customer_id: createdInv.customer_id || null,
      customer_name: name,
      customer_phone: phone,
      vehicle_id: createdInv.vehicle_id || null,
      reg_number: normReg,
      vehicle_type: vCategory,
      vehicle_category: vCategory,
      purchase_date: purchaseDate,
      expiry_date: expiryDate,
      price: price,
      amount_paid: amountPaid,
      balance_due: balanceDue,
      payment_status: payStatus,
      payment_method: payMethod,
      invoice_id: createdInv.id || null,
      invoice_number: createdInv.invoice_number || null,
      share_token: createdInv.share_token || null,
      initial_washes: initialWashes,
      remaining_washes: remainingWashes,
      redemptions_count: 0,
      status: 'ACTIVE',
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString()
    };

    // 3. Cache locally
    const packages = await this.getPackages();
    packages.unshift(newPackage);
    try {
      localStorage.setItem('trieye_car_care_packages', JSON.stringify(packages));
    } catch (e) {}

    // 4. Persist to Supabase packages table if table exists
    const sb = typeof window.getTrieyeSupabase === 'function' ? window.getTrieyeSupabase() : null;
    const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    if (sb) {
      try {
        const pkgDbRow = {
          package_id: packageId,
          package_name: 'TRIEYE Monthly Car Care Pack',
          customer_name: name,
          customer_phone: phone,
          reg_number: normReg,
          vehicle_type: vCategory,
          vehicle_category: vCategory,
          purchase_date: purchaseDate,
          expiry_date: expiryDate,
          price: price,
          amount_paid: amountPaid,
          balance_due: balanceDue,
          payment_status: payStatus,
          payment_method: payMethod,
          complete_wash: remainingWashes.complete,
          basic_wash: remainingWashes.basic,
          outer_foam_wash: remainingWashes.outer_foam,
          initial_complete: 1,
          initial_basic: 1,
          initial_outer_foam: 4,
          status: 'ACTIVE'
        };
        if (createdInv.id && uuidRegex.test(String(createdInv.id))) {
          pkgDbRow.invoice_id = createdInv.id;
        }
        if (createdInv.invoice_number) {
          pkgDbRow.invoice_number = createdInv.invoice_number;
        }
        if (createdInv.customer_id && uuidRegex.test(String(createdInv.customer_id))) {
          pkgDbRow.customer_id = createdInv.customer_id;
        }
        if (createdInv.vehicle_id && uuidRegex.test(String(createdInv.vehicle_id))) {
          pkgDbRow.vehicle_id = createdInv.vehicle_id;
        }

        const { data: insData, error: insErr } = await sb.from('packages').upsert([pkgDbRow], { onConflict: 'package_id' }).select();
        if (!insErr && insData && insData[0] && insData[0].id) {
          newPackage.id = insData[0].id;
        }
      } catch (e) {}
    }

    const fullInvoice = Object.assign({}, createdInv, {
      id: createdInv.id || newPackage.invoice_id,
      invoice_number: createdInv.invoice_number || newPackage.invoice_number,
      created_at: newPackage.created_at,
      customer_id: newPackage.customer_id,
      customer_name: newPackage.customer_name,
      customer_phone: newPackage.customer_phone,
      customers: {
        name: newPackage.customer_name,
        phone: newPackage.customer_phone,
        reg_number: newPackage.reg_number
      },
      vehicle_id: newPackage.vehicle_id,
      vehicles: {
        reg_number: newPackage.reg_number,
        vehicle_type: newPackage.vehicle_category || newPackage.vehicle_type
      },
      subtotal: price,
      discount: 0,
      discount_amount: 0,
      grand_total: price,
      amount_collected: amountPaid,
      amount_paid: amountPaid,
      balance_due: balanceDue,
      payment_method: payMethod,
      payment_status: payStatus,
      status: payStatus,
      items: [
        {
          service_name: 'TRIEYE Monthly Car Care Pack',
          description: `Package ID: ${newPackage.package_id} • 6 Washes (1 Complete + 1 Basic + 4 Outer Foam) • Valid for 30 Days (Expires: ${newPackage.expiry_date})`,
          quantity: 1,
          unit_price: price,
          total_price: price
        }
      ],
      invoice_items: [
        {
          service_name: 'TRIEYE Monthly Car Care Pack',
          description: `Package ID: ${newPackage.package_id} • 6 Washes (1 Complete + 1 Basic + 4 Outer Foam) • Valid for 30 Days (Expires: ${newPackage.expiry_date})`,
          quantity: 1,
          unit_price: price,
          total_price: price
        }
      ],
      payments: [
        {
          amount: amountPaid,
          method: payMethod,
          status: payStatus
        }
      ]
    });

    return {
      success: true,
      package: newPackage,
      invoice: fullInvoice
    };
  },

  async createPackage(payload) {
    if (payload && (payload.package_type === 'BIKE' || String(payload.package_name || '').toLowerCase().includes('bike') || String(payload.vehicle_type || payload.vehicle_category || '').toLowerCase().includes('bike') || String(payload.vehicle_type || payload.vehicle_category || '').toLowerCase().includes('scooter') || String(payload.vehicle_type || payload.vehicle_category || '').toLowerCase().includes('tourer'))) {
      return this.purchaseMonthlyBikePackage(payload);
    }
    return this.purchaseMonthlyPackage(payload);
  },

  async purchaseMonthlyBikePackage(payload) {
    if (!payload) return { success: false, error: 'Package payload required.' };

    const name = String(payload.customer_name || payload.name || '').trim();
    const phone = String(payload.customer_phone || payload.phone || '').replace(/\D/g, '').slice(-10);
    const rawReg = String(payload.reg_number || payload.reg || '').trim();
    let vCategory = payload.vehicle_category || payload.vehicle_type || 'Commuter Bike';
    const catLower = vCategory.toLowerCase();
    if (catLower.includes('scooter')) vCategory = 'Scooter';
    else if (catLower.includes('tourer')) vCategory = 'Tourer Bike';
    else vCategory = 'Commuter Bike';

    if (!name) return { success: false, error: 'Customer name is required.' };
    if (!phone || phone.length < 10) return { success: false, error: 'A valid 10-digit mobile number is required.' };
    if (!rawReg) return { success: false, error: 'Bike registration number is required.' };

    const normReg = this.formatVehicleNumber(rawReg);
    if (!this.validateVehicleNumber(normReg)) {
      return { success: false, error: 'Enter bike registration in TN 01 AB 1234 format.' };
    }

    const pkgNum = Math.floor(100000 + Math.random() * 900000);
    const packageId = payload.package_id || `TRI-BPKG-${pkgNum}`;
    const price = Number(payload.price || this.getBikePackagePriceByCategory(vCategory));
    const amountPaid = Number(payload.amount_paid !== undefined ? payload.amount_paid : (payload.amount_collected !== undefined ? payload.amount_collected : price));
    const balanceDue = Math.max(0, price - amountPaid);
    const payMethod = payload.payment_method || 'UPI';
    const payStatus = balanceDue === 0 ? 'PAID' : (amountPaid > 0 ? 'PARTIAL' : 'UNPAID');

    const purchaseDate = payload.purchase_date || this.getLocalDateIso(new Date());
    let expiryDate = payload.expiry_date;
    if (!expiryDate) {
      const exp = new Date(purchaseDate);
      exp.setDate(exp.getDate() + 30);
      expiryDate = this.getLocalDateIso(exp);
    }

    const plan = this.getBikePackagePlan(vCategory);

    // Official Bike Entitlement: 3 Washes Included
    const initialWashes = {
      bike_wash: 3,
      total: 3
    };
    const remainingWashes = Object.assign({}, initialWashes);

    // 1. Create real purchase invoice using the existing billing system
    let createdInv = {};
    if (payload._skipInvoiceCreation) {
      createdInv = {
        id: payload.invoice_id,
        invoice_number: payload.invoice_number
      };
    } else {
      const invoicePayload = {
        _isPackagePurchase: true,
        customer: {
          id: payload.customer_id || null,
          name: name,
          phone: phone,
          email: payload.customer_email || null
        },
        vehicle: {
          id: payload.vehicle_id || null,
          reg_number: normReg,
          vehicle_type: vCategory
        },
        services: [
          {
            id: 'trieye-pkg-monthly-bike-wash',
            name: 'TRIEYE Monthly Bike Wash Pack',
            description: `30-Day Bike Package (3 Washes Included) — Package ID: ${packageId} • Category: ${vCategory} • Saves ₹${plan.savings}`,
            price: price,
            quantity: 1
          }
        ],
        products: [],
        totals: {
          subtotal: price,
          discount: 0,
          grand_total: price,
          grandTotal: price,
          amount_collected: amountPaid,
          amountCollected: amountPaid,
          balance_due: balanceDue,
          balanceDue: balanceDue,
          discount_reason: ''
        },
        payment: {
          method: payMethod,
          amount: amountPaid,
          status: payStatus
        }
      };

      const invoiceRes = await this.createInvoice(invoicePayload);
      if (!invoiceRes || !invoiceRes.success) {
        return { success: false, error: (invoiceRes && invoiceRes.error) || 'Failed to generate invoice for bike package.' };
      }
      createdInv = invoiceRes.invoice || {};
    }

    // 2. Build full package record
    const newPackage = {
      id: 'bpkg_' + Date.now() + '_' + Math.floor(Math.random() * 10000),
      package_id: packageId,
      package_name: 'TRIEYE Monthly Bike Wash Pack',
      package_type: 'BIKE',
      customer_id: createdInv.customer_id || null,
      customer_name: name,
      customer_phone: phone,
      vehicle_id: createdInv.vehicle_id || null,
      reg_number: normReg,
      vehicle_type: vCategory,
      vehicle_category: vCategory,
      purchase_date: purchaseDate,
      expiry_date: expiryDate,
      price: price,
      amount_paid: amountPaid,
      balance_due: balanceDue,
      payment_status: payStatus,
      payment_method: payMethod,
      invoice_id: createdInv.id || null,
      invoice_number: createdInv.invoice_number || null,
      share_token: createdInv.share_token || (createdInv.bookings && createdInv.bookings.share_token) || '',
      initial_washes: initialWashes,
      remaining_washes: remainingWashes,
      redemptions_count: 0,
      status: 'ACTIVE',
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString()
    };

    // 3. Persist locally
    const packages = await this.getPackages();
    packages.unshift(newPackage);
    try {
      localStorage.setItem('trieye_car_care_packages', JSON.stringify(packages));
    } catch (e) {}

    // 4. Persist to Supabase packages table if table exists
    const sb = typeof window.getTrieyeSupabase === 'function' ? window.getTrieyeSupabase() : null;
    const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    if (sb) {
      try {
        const pkgDbRow = {
          package_id: packageId,
          package_name: 'TRIEYE Monthly Bike Wash Pack',
          customer_name: name,
          customer_phone: phone,
          reg_number: normReg,
          vehicle_type: vCategory,
          vehicle_category: vCategory,
          purchase_date: purchaseDate,
          expiry_date: expiryDate,
          price: price,
          amount_paid: amountPaid,
          balance_due: balanceDue,
          payment_status: payStatus,
          payment_method: payMethod,
          complete_wash: 0,
          basic_wash: 3,
          outer_foam_wash: 0,
          initial_complete: 0,
          initial_basic: 3,
          initial_outer_foam: 0,
          status: 'ACTIVE'
        };
        if (createdInv.id && uuidRegex.test(String(createdInv.id))) pkgDbRow.invoice_id = createdInv.id;
        if (createdInv.invoice_number) pkgDbRow.invoice_number = createdInv.invoice_number;
        if (createdInv.customer_id && uuidRegex.test(String(createdInv.customer_id))) pkgDbRow.customer_id = createdInv.customer_id;
        if (createdInv.vehicle_id && uuidRegex.test(String(createdInv.vehicle_id))) pkgDbRow.vehicle_id = createdInv.vehicle_id;

        const { data: insData, error: insErr } = await sb.from('packages').upsert([pkgDbRow], { onConflict: 'package_id' }).select();
        if (!insErr && insData && insData[0] && insData[0].id) {
          newPackage.id = insData[0].id;
        }
      } catch (e) {}
    }

    const fullInvoice = Object.assign({}, createdInv, {
      id: createdInv.id || newPackage.invoice_id,
      invoice_number: createdInv.invoice_number || newPackage.invoice_number,
      created_at: newPackage.created_at,
      customer_id: newPackage.customer_id,
      customer_name: newPackage.customer_name,
      customer_phone: newPackage.customer_phone,
      customers: {
        name: newPackage.customer_name,
        phone: newPackage.customer_phone,
        reg_number: newPackage.reg_number
      },
      vehicle_id: newPackage.vehicle_id,
      vehicles: {
        reg_number: newPackage.reg_number,
        vehicle_type: newPackage.vehicle_category || newPackage.vehicle_type
      },
      subtotal: price,
      discount: 0,
      discount_amount: 0,
      grand_total: price,
      amount_collected: amountPaid,
      amount_paid: amountPaid,
      balance_due: balanceDue,
      payment_method: payMethod,
      payment_status: payStatus,
      status: payStatus,
      items: [
        {
          service_name: 'TRIEYE Monthly Bike Wash Pack',
          description: `Package ID: ${newPackage.package_id} • 3 Washes Included • Category: ${vCategory} • Valid for 30 Days (Expires: ${newPackage.expiry_date}) • Saves ₹${plan.savings}`,
          quantity: 1,
          unit_price: price,
          total_price: price
        }
      ],
      invoice_items: [
        {
          service_name: 'TRIEYE Monthly Bike Wash Pack',
          description: `Package ID: ${newPackage.package_id} • 3 Washes Included • Category: ${vCategory} • Valid for 30 Days (Expires: ${newPackage.expiry_date}) • Saves ₹${plan.savings}`,
          quantity: 1,
          unit_price: price,
          total_price: price
        }
      ],
      payments: [
        {
          amount: amountPaid,
          method: payMethod,
          status: payStatus
        }
      ]
    });

    return {
      success: true,
      package: newPackage,
      invoice: fullInvoice
    };
  },

  async redeemPackageWash(packageId, washCategory, options = {}) {
    if (!packageId) return { success: false, error: 'Package ID required' };
    const pkg = await this.getPackageById(packageId);
    if (!pkg) return { success: false, error: 'Package not found' };

    const todayStr = this.getLocalDateIso(new Date());
    if (pkg.expiry_date && pkg.expiry_date < todayStr) {
      pkg.status = 'EXPIRED';
      return { success: false, error: `Package expired on ${pkg.expiry_date}. Cannot redeem washes.` };
    }

    const isBike = (pkg.package_type === 'BIKE') || 
                   String(pkg.package_name || '').toLowerCase().includes('bike') ||
                   String(pkg.package_id || '').startsWith('TRI-BPKG-');

    if (isBike) {
      // -----------------------------------------------------------------
      // BIKE REDEMPTION WORKFLOW (3 Included Washes Allocation)
      // -----------------------------------------------------------------
      if (!pkg.remaining_washes) {
        pkg.remaining_washes = { bike_wash: 3, total: 3 };
      }

      const currentCount = Number(pkg.remaining_washes.bike_wash !== undefined ? pkg.remaining_washes.bike_wash : (pkg.remaining_washes.total || 0));
      if (currentCount <= 0) {
        pkg.status = 'EXHAUSTED';
        return { success: false, error: 'All 3 washes for this bike package have been used. Normal wash prices apply.' };
      }

      const newRemaining = currentCount - 1;
      pkg.remaining_washes.bike_wash = newRemaining;
      pkg.remaining_washes.total = newRemaining;
      pkg.redemptions_count = (pkg.redemptions_count || 0) + 1;
      pkg.updated_at = new Date().toISOString();

      if (newRemaining <= 0) {
        pkg.status = 'EXHAUSTED';
      }

      const catName = `${pkg.vehicle_category || 'Bike'} Wash`;
      const cleanPkgCode = String(pkg.package_id || pkg.id).replace(/^TRI-BPKG-/, '').replace(/^TRI-PKG-/, '');
      const rdmNumber = `TRI-RDM-B${cleanPkgCode}-${String(pkg.redemptions_count).padStart(2, '0')}`;
      const payableAmt = Number(options.payable_amount || 0); // ₹0 for included wash

      const redemption = {
        id: 'rdm_' + Date.now() + '_' + Math.floor(Math.random() * 1000),
        redemption_number: rdmNumber,
        package_id: pkg.id,
        package_code: pkg.package_id,
        package_name: pkg.package_name || 'TRIEYE Monthly Bike Wash Pack',
        package_type: 'BIKE',
        customer_id: pkg.customer_id,
        customer_name: pkg.customer_name,
        customer_phone: pkg.customer_phone,
        reg_number: pkg.reg_number,
        vehicle_type: this.formatVehicleCategory(pkg.vehicle_type || pkg.vehicle_category || 'Bike'),
        wash_category: 'bike_wash',
        wash_type_name: catName,
        redeemed_at: new Date().toISOString(),
        redeemed_date: todayStr,
        expiry_date: pkg.expiry_date,
        payable_amount: payableAmt,
        staff_notes: options.notes || '',
        balance_snapshot: {
          bike_wash: newRemaining,
          total: newRemaining
        }
      };

      const packages = await this.getPackages();
      const idx = packages.findIndex(p => p.id === pkg.id || p.package_id === pkg.package_id);
      if (idx !== -1) {
        packages[idx] = pkg;
      } else {
        packages.unshift(pkg);
      }
      try {
        localStorage.setItem('trieye_car_care_packages', JSON.stringify(packages));
      } catch (e) {}

      let redemptions = [];
      try {
        redemptions = JSON.parse(localStorage.getItem('trieye_package_redemptions')) || [];
      } catch (e) {}
      redemptions.unshift(redemption);
      try {
        localStorage.setItem('trieye_package_redemptions', JSON.stringify(redemptions));
      } catch (e) {}

      const sb = typeof window.getTrieyeSupabase === 'function' ? window.getTrieyeSupabase() : null;
      const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
      if (sb) {
        try {
          await sb.from('packages').update({
            basic_wash: newRemaining,
            status: pkg.status,
            updated_at: new Date().toISOString()
          }).eq('package_id', pkg.package_id);

          const rdmRow = {
            redemption_number: redemption.redemption_number,
            package_code: pkg.package_id,
            wash_category: 'bike_wash',
            wash_type_name: catName,
            payable_amount: payableAmt,
            staff_notes: options.notes || '',
            balance_snapshot: redemption.balance_snapshot,
            redeemed_at: redemption.redeemed_at
          };
          if (pkg.id && uuidRegex.test(String(pkg.id))) {
            rdmRow.package_id = pkg.id;
          }
          await sb.from('package_redemptions').insert([rdmRow]);
        } catch (e) {}

        try {
          const bPayload = {
            booking_date: todayStr,
            status: 'COMPLETED',
            source: 'PACKAGE_REDEMPTION',
            total_amount: payableAmt,
            booking_time: redemption.redemption_number
          };
          if (pkg.customer_id && uuidRegex.test(String(pkg.customer_id))) bPayload.customer_id = pkg.customer_id;
          if (pkg.vehicle_id && uuidRegex.test(String(pkg.vehicle_id))) bPayload.vehicle_id = pkg.vehicle_id;
          await sb.from('bookings').insert(bPayload);
        } catch (e) {}
      }

      return {
        success: true,
        package: pkg,
        redemption: redemption
      };
    }

    // -----------------------------------------------------------------
    // CAR REDEMPTION WORKFLOW (Complete / Basic / Outer Foam)
    // -----------------------------------------------------------------
    const validCategories = ['complete', 'basic', 'outer_foam'];
    if (!validCategories.includes(washCategory)) {
      return { success: false, error: 'Invalid wash category selected.' };
    }

    if (!pkg.remaining_washes) {
      pkg.remaining_washes = { complete: 1, basic: 1, outer_foam: 4, total: 6 };
    }

    const currentCount = Number(pkg.remaining_washes[washCategory]) || 0;
    if (currentCount <= 0) {
      const catLabel = washCategory === 'complete' ? 'Complete Wash' : (washCategory === 'basic' ? 'Basic Wash' : 'Outer Foam Wash');
      return { success: false, error: `No remaining washes available for ${catLabel}.` };
    }

    pkg.remaining_washes[washCategory] = currentCount - 1;
    pkg.redemptions_count = (pkg.redemptions_count || 0) + 1;
    pkg.updated_at = new Date().toISOString();

    const totalRemaining = (Number(pkg.remaining_washes.complete) || 0) +
                           (Number(pkg.remaining_washes.basic) || 0) +
                           (Number(pkg.remaining_washes.outer_foam) || 0);

    pkg.remaining_washes.total = totalRemaining;

    if (totalRemaining <= 0) {
      pkg.status = 'EXHAUSTED';
    }

    const catName = washCategory === 'complete' ? 'Complete Wash' : (washCategory === 'basic' ? 'Basic Wash' : 'Outer Foam Wash');
    const cleanPkgCode = String(pkg.package_id || pkg.id).replace(/^TRI-PKG-/, '');
    const rdmNumber = `TRI-RDM-${cleanPkgCode}-${String(pkg.redemptions_count).padStart(2, '0')}`;

    const payableAmt = Number(options.payable_amount || 0); // ₹0 for included wash

    const redemption = {
      id: 'rdm_' + Date.now() + '_' + Math.floor(Math.random() * 1000),
      redemption_number: rdmNumber,
      package_id: pkg.id,
      package_code: pkg.package_id,
      package_name: pkg.package_name || 'TRIEYE Monthly Car Care Pack',
      customer_id: pkg.customer_id,
      customer_name: pkg.customer_name,
      customer_phone: pkg.customer_phone,
      reg_number: pkg.reg_number,
      vehicle_type: this.formatVehicleCategory(pkg.vehicle_type || pkg.vehicle_category || 'Car'),
      wash_category: washCategory,
      wash_type_name: catName,
      redeemed_at: new Date().toISOString(),
      redeemed_date: todayStr,
      expiry_date: pkg.expiry_date,
      payable_amount: payableAmt,
      staff_notes: options.notes || '',
      balance_snapshot: {
        complete: pkg.remaining_washes.complete,
        basic: pkg.remaining_washes.basic,
        outer_foam: pkg.remaining_washes.outer_foam,
        total: totalRemaining
      }
    };

    const packages = await this.getPackages();
    const idx = packages.findIndex(p => p.id === pkg.id || p.package_id === pkg.package_id);
    if (idx !== -1) {
      packages[idx] = pkg;
    } else {
      packages.unshift(pkg);
    }
    try {
      localStorage.setItem('trieye_car_care_packages', JSON.stringify(packages));
    } catch (e) {}

    let redemptions = [];
    try {
      redemptions = JSON.parse(localStorage.getItem('trieye_package_redemptions')) || [];
    } catch (e) {}
    redemptions.unshift(redemption);
    try {
      localStorage.setItem('trieye_package_redemptions', JSON.stringify(redemptions));
    } catch (e) {}

    const sb = typeof window.getTrieyeSupabase === 'function' ? window.getTrieyeSupabase() : null;
    const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    if (sb) {
      try {
        await sb.from('packages').update({
          complete_wash: pkg.remaining_washes.complete,
          basic_wash: pkg.remaining_washes.basic,
          outer_foam_wash: pkg.remaining_washes.outer_foam,
          status: pkg.status,
          updated_at: new Date().toISOString()
        }).eq('package_id', pkg.package_id);

        const rdmRow = {
          redemption_number: redemption.redemption_number,
          package_code: pkg.package_id,
          wash_category: washCategory,
          wash_type_name: catName,
          payable_amount: payableAmt,
          staff_notes: options.notes || '',
          balance_snapshot: redemption.balance_snapshot,
          redeemed_at: redemption.redeemed_at
        };
        if (pkg.id && uuidRegex.test(String(pkg.id))) {
          rdmRow.package_id = pkg.id;
        }
        await sb.from('package_redemptions').insert([rdmRow]);
      } catch (e) {}

      try {
        const bPayload = {
          booking_date: todayStr,
          status: 'COMPLETED',
          source: 'PACKAGE_REDEMPTION',
          total_amount: payableAmt,
          booking_time: redemption.redemption_number
        };
        if (pkg.customer_id && uuidRegex.test(String(pkg.customer_id))) bPayload.customer_id = pkg.customer_id;
        if (pkg.vehicle_id && uuidRegex.test(String(pkg.vehicle_id))) bPayload.vehicle_id = pkg.vehicle_id;
        await sb.from('bookings').insert(bPayload);
      } catch (e) {}
    }

    return {
      success: true,
      package: pkg,
      redemption: redemption
    };
  },

  async getPackageRedemptions(packageId) {
    let redemptions = [];
    try {
      redemptions = JSON.parse(localStorage.getItem('trieye_package_redemptions')) || [];
    } catch (e) {}

    const sb = typeof window.getTrieyeSupabase === 'function' ? window.getTrieyeSupabase() : null;
    if (sb) {
      try {
        const { data, error } = await sb.from('package_redemptions').select('*').order('redeemed_at', { ascending: false });
        if (!error && Array.isArray(data) && data.length > 0) {
          const map = {};
          redemptions.forEach(r => { if (r && (r.id || r.redemption_number)) map[r.redemption_number || r.id] = r; });
          data.forEach(r => { map[r.redemption_number || r.id] = Object.assign({}, map[r.redemption_number || r.id] || {}, r); });
          redemptions = Object.values(map);
          try { localStorage.setItem('trieye_package_redemptions', JSON.stringify(redemptions)); } catch (e) {}
        }
      } catch (e) {}
    }

    if (packageId) {
      const clean = String(packageId).trim().toUpperCase();
      return redemptions.filter(r => 
        (r.package_id && String(r.package_id).toUpperCase() === clean) ||
        (r.package_code && String(r.package_code).toUpperCase() === clean)
      );
    }
    return redemptions;
  }
};

// Authoritative TRIEYE WhatsApp Integration Engine
// =======================================================
const TrieyeWhatsApp = {
  // 1. Phone number normalization & validation
  normalizePhone(raw) {
    if (!raw) return null;
    let digits = String(raw).replace(/\D/g, '');
    if (!digits) return null;
    // Strip leading 0 if 11 digits
    if (digits.length === 11 && digits.startsWith('0')) {
      digits = digits.slice(1);
    }
    // 10-digit Indian number -> prepend 91
    if (digits.length === 10) {
      return '91' + digits;
    }
    // 12-digit already starting with 91
    if (digits.length === 12 && digits.startsWith('91')) {
      return digits;
    }
    // International numbers with country code: 11-14 digits
    if (digits.length >= 11 && digits.length <= 14) {
      return digits;
    }
    return null;
  },

  isValidPhone(raw) {
    const norm = this.normalizePhone(raw);
    if (!norm) return false;
    // Standard Indian mobile: 91 followed by 10 digits starting with 6, 7, 8, or 9
    return /^91[6-9]\d{9}$/.test(norm) || (norm.length >= 11 && norm.length <= 14);
  },

  buildUrl(rawPhone, text) {
    const norm = this.normalizePhone(rawPhone);
    if (!norm) return null;
    return `https://wa.me/${norm}${text ? `?text=${encodeURIComponent(text)}` : ''}`;
  },

  // 2. Safe popup launcher with blocked-popup fallback modal
  openChat(rawPhone, text, options = {}) {
    const norm = this.normalizePhone(rawPhone);
    if (!norm) {
      const err = `Customer phone number is missing or invalid: "${rawPhone || 'N/A'}". Please provide a valid 10-digit mobile number.`;
      if (typeof window !== 'undefined' && typeof window.showToast === 'function') {
        window.showToast('❌ ' + err, true);
      } else if (typeof alert === 'function') {
        alert(err);
      }
      return false;
    }

    const url = this.buildUrl(norm, text);
    if (!url) return false;

    let popup = options.popup || null;
    let opened = false;

    try {
      if (popup && !popup.closed) {
        popup.location.href = url;
        opened = true;
      } else if (typeof window !== 'undefined') {
        // Direct synchronous window.open
        popup = window.open(url, '_blank', 'noopener,noreferrer');
        if (popup && !popup.closed && typeof popup.closed !== 'undefined') {
          opened = true;
        }
      }
    } catch (e) {
      console.warn('TrieyeWhatsApp: window.open failed:', e);
      opened = false;
    }

    if (opened) {
      if (typeof window !== 'undefined' && typeof window.showToast === 'function') {
        window.showToast('💬 Opening WhatsApp...', false);
      }
      return true;
    }

    // Popup blocked: surface accessible fallback modal
    this.showFallbackModal(norm, text, url);
    return false;
  },

  showFallbackModal(phone, text, url) {
    if (typeof document === 'undefined') return;
    let modal = document.getElementById('trieye-whatsapp-fallback-modal');
    if (!modal) {
      modal = document.createElement('div');
      modal.id = 'trieye-whatsapp-fallback-modal';
      modal.className = 'dash-modal-backdrop';
      modal.style.zIndex = '9999999';
      modal.style.display = 'none';
      modal.style.position = 'fixed';
      modal.style.top = '0';
      modal.style.left = '0';
      modal.style.width = '100vw';
      modal.style.height = '100vh';
      modal.style.background = 'rgba(0,0,0,0.75)';
      modal.style.backdropFilter = 'blur(4px)';
      modal.style.alignItems = 'center';
      modal.style.justifyContent = 'center';
      modal.style.padding = '1rem';
      modal.style.boxSizing = 'border-box';
      document.body.appendChild(modal);
    }

    const cleanDisplayPhone = phone.startsWith('91') ? `+91 ${phone.slice(2)}` : phone;

    modal.innerHTML = `
      <div class="dash-modal" style="max-width:480px; width:100%; background:#0f172a; border:1px solid #334155; border-radius:12px; box-shadow:0 20px 40px rgba(0,0,0,0.6); overflow:hidden; font-family:'Inter',sans-serif; color:#fff;" onclick="event.stopPropagation();">
        <div style="background:linear-gradient(90deg, #166534 0%, #1e293b 100%); padding:1rem 1.25rem; display:flex; justify-content:space-between; align-items:center; border-bottom:1px solid #334155;">
          <div style="display:flex; align-items:center; gap:0.5rem; font-weight:700; font-size:1.05rem;">
            <span>💬</span> <span>Open WhatsApp</span>
          </div>
          <button type="button" onclick="document.getElementById('trieye-whatsapp-fallback-modal').style.display='none'" style="background:none; border:none; color:#94a3b8; font-size:1.35rem; cursor:pointer; line-height:1;">&times;</button>
        </div>
        <div style="padding:1.25rem;">
          <p style="font-size:0.9rem; color:#cbd5e1; margin:0 0 1rem 0; line-height:1.5;">
            Your browser prevented opening WhatsApp in a new tab automatically. Click the button below to open WhatsApp directly:
          </p>
          <div style="background:#1e293b; border:1px solid #334155; border-radius:8px; padding:0.75rem 1rem; margin-bottom:1.25rem;">
            <div style="font-size:0.75rem; color:#94a3b8; margin-bottom:3px;">Recipient Number</div>
            <div style="font-family:'IBM Plex Mono',monospace; font-size:1.05rem; font-weight:700; color:#38bdf8;">${cleanDisplayPhone}</div>
          </div>
          <div style="display:flex; flex-direction:column; gap:0.65rem;">
            <a href="${url}" target="_blank" rel="noopener noreferrer" id="trieye-wa-open-link" style="display:flex; align-items:center; justify-content:center; gap:8px; background:#22c55e; color:#ffffff; font-weight:700; font-size:0.95rem; text-decoration:none; padding:0.75rem 1rem; border-radius:8px; box-shadow:0 4px 12px rgba(34,197,94,0.3); text-align:center;">
              <span>💬</span> <span>Open WhatsApp Now</span>
            </a>
            <button type="button" id="trieye-wa-copy-btn" style="background:#334155; color:#f1f5f9; border:1px solid #475569; font-weight:600; font-size:0.85rem; padding:0.65rem 1rem; border-radius:8px; cursor:pointer; display:flex; align-items:center; justify-content:center; gap:6px;">
              <span>📋</span> <span>Copy Message Text</span>
            </button>
          </div>
        </div>
      </div>
    `;

    const copyBtn = modal.querySelector('#trieye-wa-copy-btn');
    if (copyBtn) {
      copyBtn.onclick = () => {
        try {
          if (navigator.clipboard && navigator.clipboard.writeText) {
            navigator.clipboard.writeText(text);
          }
          copyBtn.innerHTML = '<span>✅</span> <span>Message Copied!</span>';
          setTimeout(() => {
            copyBtn.innerHTML = '<span>📋</span> <span>Copy Message Text</span>';
          }, 2000);
        } catch (e) {
          alert('Unable to copy message automatically.');
        }
      };
    }

    modal.style.display = 'flex';
  },

  // 3. Message Formatters for all sections
  formatBookingMessage(b) {
    if (!b) return '';
    const custName = b.name || b.customer_name || 'Valued Customer';
    const bookingRef = b.invoice_ref || (b.id && b.id.length > 8 ? `TRI-${b.id.substring(0, 8).toUpperCase()}` : (b.id || 'N/A'));
    const bDate = b.booking_date || b.date || 'Immediate';
    const slot = b.slot || b.time_slot || b.slot_time || '';
    const dateSlotDisplay = slot ? `${bDate} (${slot})` : bDate;
    const vType = b.vehicle_type || b.vehicleModel || b.vehicleType || '';
    const vReg = b.reg || b.reg_number || '';
    const vehDisplay = vReg ? `${vReg}${vType ? ` (${vType})` : ''}` : (vType || 'Vehicle');
    const serviceName = b.service || b.service_name || 'Detailing Service';
    const amt = Number(b.price !== undefined ? b.price : (b.total_amount || 0));
    const payStatus = (b.payStatus || b.status || 'CONFIRMED').toUpperCase();

    return `*TRIEYE STUDIO — BOOKING CONFIRMATION*\n\n` +
      `Hi ${custName},\n\n` +
      `Thank you for booking with TRIEYE DETAILING!\nHere are your booking details:\n\n` +
      `*Booking Ref:* ${bookingRef}\n` +
      `*Date & Time:* ${dateSlotDisplay}\n` +
      `*Vehicle:* ${vehDisplay}\n` +
      `*Service:* ${serviceName}\n` +
      `*Estimated Amount:* ₹${amt.toLocaleString('en-IN')}\n` +
      `*Status:* ${payStatus}\n\n` +
      `*Studio Location:*\n` +
      `1st, 19, 6th Street, Main Rd, Baba Nagar, Villivakkam, Chennai 600049\n` +
      `*Contact:* +91 99401 81934 / +91 93630 68836\n\n` +
      `We look forward to serving you!\n` +
      `*TRIEYE DETAILING*\n` +
      `*Detail • Precision • Protection*`;
  },

  formatInvoiceMessage(inv) {
    if (!inv) return '';
    const cust = inv.customers || {
      name: inv.customer_name || inv.name,
      phone: inv.customer_phone || inv.phone
    };
    const veh = inv.vehicles || {
      reg_number: inv.reg_number || inv.reg,
      vehicle_type: inv.vehicle_type || inv.vehicleType || inv.vehicleModel
    };
    const items = inv.invoice_items || inv.items || [];
    const serviceItems = [];
    const productItems = [];
    items.forEach(it => {
      const isProd = it.item_type === 'PRODUCT' || it.is_product || 
        ['Chain Loop', 'Perfume', 'Fabric Cloth'].includes(it.service_name) ||
        (!it.service_id && !['Foam Wash', 'Ceramic Coating', 'Interior Deep Cleaning', 'Full Detail Combo', 'PPF', 'Paint Protection Film', 'Underbody Anti-Rust Coating', 'Bike Detailing'].some(s => (it.service_name||'').toLowerCase().includes(s.toLowerCase())));
      if (isProd) productItems.push(it);
      else serviceItems.push(it);
    });

    let itemsText = '';
    if (serviceItems.length > 0) {
      itemsText += '\n*Detailing Services:*\n' + serviceItems.map(s => `• ${s.service_name || s.name} (x${s.quantity || 1}) - ₹${Number(s.total_price !== undefined ? s.total_price : s.price || 0).toLocaleString('en-IN')}`).join('\n') + '\n';
    }
    if (productItems.length > 0) {
      itemsText += '\n*Add-on Products & Accessories:*\n' + productItems.map(p => `• ${p.service_name || p.name} (x${p.quantity || 1}) - ₹${Number(p.total_price !== undefined ? p.total_price : p.price || 0).toLocaleString('en-IN')}`).join('\n') + '\n';
    }
    if (!itemsText && (inv.service || inv.service_name)) {
      itemsText = `\n*Service:* ${inv.service || inv.service_name}\n`;
    }

    const metrics = (typeof window !== 'undefined' && window.TrieyeDB && typeof window.TrieyeDB.calculateBillMetrics === 'function')
      ? window.TrieyeDB.calculateBillMetrics(inv)
      : (TrieyeDB && typeof TrieyeDB.calculateBillMetrics === 'function' ? TrieyeDB.calculateBillMetrics(inv) : {
          originalBillAmount: Number(inv.subtotal || inv.grand_total || inv.price || 0),
          finalBillAmount: Number(inv.grand_total || inv.total_amount || inv.price || 0),
          amountCollected: Number(inv.amount_collected || (inv.payments && inv.payments[0]?.amount) || (inv.status === 'PAID' ? (inv.grand_total || inv.price) : 0)),
          balanceDue: Number(inv.balance_due || 0),
          paymentStatus: (inv.status || 'UNPAID').toUpperCase(),
          paymentMethod: inv.payment_method || (inv.payments && inv.payments[0]?.method) || 'Cash',
          isFullyPaid: (inv.status || '').toUpperCase() === 'PAID',
          isPartial: (inv.status || '').toUpperCase() === 'PARTIAL' || (inv.status || '').toUpperCase() === 'PARTIALLY PAID'
        });

    const lessAmt = Number(metrics.lessAmount || metrics.discountAmount || inv.discount || 0);
    const lessText = lessAmt > 0 ? `₹${lessAmt.toLocaleString('en-IN')}` : '₹0';
    const balText = `₹${Number(metrics.balanceDue || 0).toLocaleString('en-IN')}`;
    const pMethod = metrics.paymentMethod ? (typeof formatPaymentMethod === 'function' ? formatPaymentMethod(metrics.paymentMethod) : metrics.paymentMethod) : 'Cash';
    
    let paymentLines = 
`*Service Price:* ₹${Number(metrics.originalBillAmount || 0).toLocaleString('en-IN')}
*Less Amount:* ${lessText}
*Final Bill Amount:* ₹${Number(metrics.finalBillAmount || 0).toLocaleString('en-IN')}
*Amount Collected:* ₹${Number(metrics.amountCollected || 0).toLocaleString('en-IN')}
*Balance Due:* ${balText}
*Payment Status:* ${metrics.isFullyPaid ? `PAID (${pMethod})` : (metrics.isPartial ? `PARTIAL (${pMethod})` : 'UNPAID')}`;

    const invRef = inv.invoice_number || inv.invoice_ref || ((inv.id && inv.id.length > 8) ? `TR-${inv.id.substring(0, 8).toUpperCase()}` : (inv.id || 'TR-INVOICE'));
    const shareToken = inv.share_token || (inv.bookings && inv.bookings.share_token) || '';
    let invoiceUrl = '';
    if (shareToken) {
      if (typeof getPublicInvoiceUrl === 'function') {
        invoiceUrl = getPublicInvoiceUrl(shareToken);
      } else {
        const isLocalHost = typeof window !== 'undefined' && (!window.location.origin || 
                            window.location.hostname === 'localhost' || 
                            window.location.hostname === '127.0.0.1' || 
                            window.location.protocol === 'file:');
        const baseOrigin = isLocalHost ? 'https://trieye-website.vercel.app' : (typeof window !== 'undefined' ? window.location.origin : 'https://trieye-website.vercel.app');
        invoiceUrl = `${baseOrigin}/invoice?token=${encodeURIComponent(shareToken)}`;
      }
    }
    const invoiceLinkLine = invoiceUrl ? `\n*View Digital Invoice:*\n${invoiceUrl}\n` : '';

    const vCat = typeof formatVehicleCategory === 'function' ? formatVehicleCategory(veh.vehicle_type || 'Car') : (veh.vehicle_type || 'Car');
    const vDisplay = veh.reg_number ? `${veh.reg_number}${vCat ? ` (${vCat})` : ''}` : (vCat || 'N/A');

    return `*TRIEYE STUDIO — INVOICE*\n\n` +
      `Hi ${cust.name || 'Valued Customer'},\n\n` +
      `Thank you for choosing TRIEYE DETAILING.\nYour invoice is ready.\n\n` +
      `*Invoice:* ${invRef}\n` +
      `*Vehicle:* ${vDisplay}\n` +
      itemsText + '\n' +
      paymentLines + '\n' +
      invoiceLinkLine + '\n' +
      `Thank you,\n` +
      `*TRIEYE DETAILING*\n` +
      `*Detail • Precision • Protection*`;
  },

  formatCompletedJobMessage(b) {
    if (!b) return '';
    const custName = b.name || b.customer_name || 'Valued Customer';
    const ref = b.invoice_ref || (b.id && b.id.length > 8 ? `TRI-${b.id.substring(0, 8).toUpperCase()}` : (b.id || 'N/A'));
    const vType = typeof formatVehicleCategory === 'function' ? formatVehicleCategory(b.vehicleModel || b.vehicleType || 'Car') : (b.vehicleModel || b.vehicleType || 'Car');
    const vReg = b.reg || b.reg_number || 'Vehicle';
    const vehDisplay = `${vReg} (${vType})`;
    const serviceName = b.service || b.service_name || 'Detailing Service';
    const metrics = (typeof window !== 'undefined' && window.TrieyeDB && typeof window.TrieyeDB.calculateBillMetrics === 'function')
      ? window.TrieyeDB.calculateBillMetrics(b)
      : (TrieyeDB && typeof TrieyeDB.calculateBillMetrics === 'function' ? TrieyeDB.calculateBillMetrics(b) : {
          finalBillAmount: Number(b.price || b.total_amount || 0),
          amountCollected: Number((b.payStatus || '').toUpperCase() === 'PAID' ? (b.price || b.total_amount || 0) : (b.paid_amount || 0)),
          balanceDue: 0,
          paymentStatus: (b.payStatus || 'PAID').toUpperCase(),
          paymentMethod: b.payMethod || 'UPI'
        });
    const pMethod = metrics.paymentMethod ? (typeof formatPaymentMethod === 'function' ? formatPaymentMethod(metrics.paymentMethod) : metrics.paymentMethod) : 'UPI';
    const shareToken = b.share_token || '';
    const invoiceUrl = shareToken && typeof getPublicInvoiceUrl === 'function' ? getPublicInvoiceUrl(shareToken) : (shareToken ? `https://trieye-website.vercel.app/invoice?token=${encodeURIComponent(shareToken)}` : '');
    const invoiceLinkLine = invoiceUrl ? `\n*View Invoice Receipt:*\n${invoiceUrl}\n` : '';

    return `*TRIEYE STUDIO — JOB COMPLETED & READY FOR PICKUP*\n\n` +
      `Hi ${custName},\n\n` +
      `Your vehicle service has been completed with precision at TRIEYE DETAILING and is ready for pickup! 🚗✨\n\n` +
      `*Job Ref:* ${ref}\n` +
      `*Vehicle:* ${vehDisplay}\n` +
      `*Completed Service:* ${serviceName}\n\n` +
      `*Final Bill Amount:* ₹${Number(metrics.finalBillAmount || 0).toLocaleString('en-IN')}\n` +
      `*Amount Collected:* ₹${Number(metrics.amountCollected || 0).toLocaleString('en-IN')}\n` +
      `*Balance Due:* ₹${Number(metrics.balanceDue || 0).toLocaleString('en-IN')}\n` +
      `*Payment Status:* ${metrics.paymentStatus} (${pMethod})\n` +
      invoiceLinkLine + '\n' +
      `*Studio Location:*\n` +
      `1st, 19, 6th Street, Main Rd, Baba Nagar, Villivakkam, Chennai 600049\n` +
      `*Contact:* +91 99401 81934 / +91 93630 68836\n\n` +
      `Thank you for trusting TRIEYE DETAILING!\n` +
      `*Detail • Precision • Protection*`;
  },

  formatPackagePurchaseMessage(pkg) {
    if (!pkg) return '';
    const isBike = pkg.package_type === 'BIKE' || String(pkg.package_id || pkg.package_code || '').includes('BPKG');
    const custName = pkg.customer_name || 'Valued Customer';
    const pkgId = pkg.package_code || pkg.package_id || 'TRI-PKG';
    const planName = pkg.package_name || (isBike ? 'TRIEYE Monthly Bike Wash Pack' : 'TRIEYE Monthly Car Care Pack');
    const vCat = typeof formatVehicleCategory === 'function' ? formatVehicleCategory(pkg.vehicle_category || pkg.vehicle_type || (isBike ? 'Bike' : 'Car')) : (pkg.vehicle_category || pkg.vehicle_type);
    const vReg = pkg.reg_number || 'N/A';
    const vehDisplay = `${vReg} (${vCat})`;
    const price = Number(pkg.price || 0);
    const pStatus = (pkg.payment_status || 'PAID').toUpperCase();
    const expDate = pkg.expiry_date || '-';

    let washAllocationText = '';
    if (isBike) {
      washAllocationText = `• 3 Included Bike Washes (Valid for 30 days)`;
    } else {
      const rem = pkg.remaining_washes || {};
      const comp = rem.complete !== undefined ? rem.complete : 1;
      const basic = rem.basic !== undefined ? rem.basic : 1;
      const outer = rem.outer_foam !== undefined ? rem.outer_foam : 4;
      washAllocationText = 
`• Complete Wash: ${comp}
• Basic Wash: ${basic}
• Outer Foam Wash: ${outer}
*Total Included Washes:* 6 Washes`;
    }

    return `*TRIEYE STUDIO — ${isBike ? 'BIKE' : 'CAR'} CARE PACKAGE ACTIVATED*\n\n` +
      `Hi ${custName},\n\n` +
      `Thank you for subscribing to the *${planName}*! Your package is now active. 🎉\n\n` +
      `*Package ID:* ${pkgId}\n` +
      `*Vehicle:* ${vehDisplay}\n` +
      `*Package Price:* ₹${price.toLocaleString('en-IN')}\n` +
      `*Payment Status:* ${pStatus}\n` +
      `*Validity:* 30 Days (Valid until ${expDate})\n\n` +
      `*Included Wash Allocation:*\n` +
      `${washAllocationText}\n\n` +
      `Please present your vehicle registration number or Package ID upon arrival at the studio to redeem your washes.\n\n` +
      `*Studio Location:*\n` +
      `1st, 19, 6th Street, Main Rd, Baba Nagar, Villivakkam, Chennai 600049\n` +
      `*Contact:* +91 99401 81934 / +91 93630 68836\n\n` +
      `Thank you,\n` +
      `*TRIEYE DETAILING*\n` +
      `*Detail • Precision • Protection*`;
  },

  formatPackageRedemptionMessage(r) {
    if (!r) return '';
    const snap = r.balance_snapshot || {};
    const isBike = r.package_type === 'BIKE' || 
                   r.wash_category === 'bike_wash' || 
                   String(r.package_code || r.package_id || '').includes('BPKG');

    const payableText = Number(r.payable_amount || 0) > 0 ? `₹${Number(r.payable_amount).toLocaleString('en-IN')}` : '₹0 (Included in Package)';

    let balanceSection = '';
    if (isBike) {
      const bikeLeft = snap.bike_wash !== undefined ? snap.bike_wash : (snap.total !== undefined ? snap.total : 0);
      balanceSection = `*Updated Remaining Wash Balance:*\n` +
        `• Included Bike Washes: ${bikeLeft} remaining (out of 3)\n` +
        `*Total Washes Left:* ${bikeLeft} / 3\n`;
    } else {
      const compLeft = snap.complete ?? 0;
      const basicLeft = snap.basic ?? 0;
      const outerLeft = snap.outer_foam ?? 0;
      const totalLeft = snap.total !== undefined ? snap.total : (compLeft + basicLeft + outerLeft);
      balanceSection = `*Updated Remaining Wash Balance:*\n` +
        `• Complete Wash: ${compLeft} remaining\n` +
        `• Basic Wash: ${basicLeft} remaining\n` +
        `• Outer Foam Wash: ${outerLeft} remaining\n` +
        `*Total Washes Left:* ${totalLeft}\n`;
    }

    const vCat = typeof formatVehicleCategory === 'function' ? formatVehicleCategory(r.vehicle_type || (isBike ? 'Bike' : 'Car')) : (r.vehicle_type || (isBike ? 'Bike' : 'Car'));

    return `*TRIEYE DETAILING — ${isBike ? 'BIKE PACKAGE' : 'CAR PACKAGE'} REDEMPTION RECEIPT*\n\n` +
      `Hi ${r.customer_name || 'Valued Customer'},\n\n` +
      `Your wash redemption has been recorded successfully.\n\n` +
      `*Receipt #:* ${r.redemption_number || r.id}\n` +
      `*Package ID:* ${r.package_code || r.package_id || '-'}\n` +
      `*Vehicle:* ${r.reg_number || 'N/A'} (${vCat})\n\n` +
      `*Today's Wash Redeemed:* ${r.wash_type_name || (isBike ? 'Bike Wash' : 'Wash')}\n` +
      `*Today's Payable Amount:* ${payableText}\n\n` +
      balanceSection + '\n' +
      `*Package Valid Until:* ${r.expiry_date || '-'}\n\n` +
      `Thank you for choosing TRIEYE DETAILING!\n` +
      `*Detail • Precision • Protection*`;
  },

  formatCustomerChatMessage(c, phone) {
    const custName = (c && c.name) ? c.name : 'Valued Customer';
    const veh = c && (c.reg || c.vehicleType) ? `${c.reg || ''}${c.vehicleType ? ` (${c.vehicleType})` : ''}`.trim() : '';
    const vehLine = veh ? ` for your vehicle ${veh}` : '';

    return `Hi ${custName},\n\n` +
      `Greetings from TRIEYE DETAILING Studio!\n` +
      `How may we assist you today${vehLine}?\n\n` +
      `*TRIEYE DETAILING*\n` +
      `*Detail • Precision • Protection*\n` +
      `Contact: +91 99401 81934 / +91 93630 68836`;
  }
};

TrieyeDB.WhatsApp = TrieyeWhatsApp;

if (typeof window !== 'undefined') {
  window.TrieyeDB = TrieyeDB;
  window.TrieyeWhatsApp = TrieyeWhatsApp;
  window.formatVehicleNumber = TrieyeDB.formatVehicleNumber.bind(TrieyeDB);
  window.validateVehicleNumber = TrieyeDB.validateVehicleNumber.bind(TrieyeDB);
  window.normalizeVehicleNumber = TrieyeDB.normalizeVehicleNumber.bind(TrieyeDB);
  window.formatVehicleReg = TrieyeDB.formatVehicleReg.bind(TrieyeDB);
  window.validateVehicleReg = TrieyeDB.validateVehicleReg.bind(TrieyeDB);
  window.normalizeVehicleReg = TrieyeDB.normalizeVehicleReg.bind(TrieyeDB);
  window.formatVehicleCategory = TrieyeDB.formatVehicleCategory.bind(TrieyeDB);
}

if (typeof globalThis !== 'undefined') {
  globalThis.TrieyeDB = TrieyeDB;
  globalThis.TrieyeWhatsApp = TrieyeWhatsApp;
}



