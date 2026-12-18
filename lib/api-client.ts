import { normalizeEmail } from './email'
import { sessionManager } from './session-manager'
import type { WithdrawalRecord, WithdrawalRequest } from './withdrawal'

// Every call goes to the dashboard's own /api routes, which call the SoldOut
// API server-side with the signed-in user's access token. The browser holds
// no token: the session is an httpOnly cookie sent automatically.
const PROXY_BASE_URL = '/api'

export class ApiError extends Error {
  constructor(
    message: string,
    public statusCode?: number,
    public response?: unknown
  ) {
    super(message)
    this.name = 'ApiError'
  }
}

/**
 * The request field a failed call was about, when the API names one, so a form
 * can show the reason beside that input rather than only in a toast.
 */
export function apiErrorField(error: unknown): string | undefined {
  if (!(error instanceof ApiError)) return undefined
  const field = (error.response as { field?: unknown } | null | undefined)?.field
  return typeof field === 'string' ? field : undefined
}

export async function apiRequest<T>(
  endpoint: string,
  options: RequestInit = {},
  // Kept so existing call sites compile; every request goes through /api.
  _useProxy = true
): Promise<T> {
  void _useProxy
  const url = `${PROXY_BASE_URL}${endpoint}`

  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  }

  // Merge additional headers
  if (options.headers) {
    const optHeaders = options.headers as Record<string, string>
    Object.assign(headers, optHeaders)
  }

  try {
    const fetchOptions: RequestInit = {
      ...options,
      headers,
      credentials: 'same-origin',
    }

    console.log('API Request:', { url, method: fetchOptions.method })

    const response = await fetch(url, fetchOptions)

    console.log('API Response:', {
      url,
      status: response.status,
      ok: response.ok,
      statusText: response.statusText
    })

    // Check if response is ok before parsing
    if (!response.ok) {
      let errorMessage = response.status >= 500
        ? 'SoldOut is having trouble right now. Please try again in a few minutes.'
        : 'Something about this request was rejected. Please check the details and try again.'
      let errorData = null

      try {
        errorData = await response.json()
        console.log('API Error Data:', errorData)
        // Some routes put the reason in `error` and leave `message` empty.
        errorMessage = errorData.message || (typeof errorData.error === 'string' ? errorData.error : '') || errorMessage
      } catch (_) {
        // Not JSON: keep the status-based message rather than a bare "Bad Gateway"
      }

      // The session ended (refresh refused, or signed out elsewhere): sign in again.
      if (response.status === 401 && errorData?.authRequired) {
        sessionManager.signIn()
      }

      throw new ApiError(
        errorMessage,
        response.status,
        errorData
      )
    }

    const data = await response.json()
    console.log('API Success Data:', data)
    return data
  } catch (error) {
    console.error('API Request Error:', error)

    if (error instanceof ApiError) {
      throw error
    }

    // Handle network errors specifically
    if (error instanceof TypeError && error.message === 'Failed to fetch') {
      throw new ApiError(
        'Network error: Unable to connect to the server. Please check your internet connection or try again later.',
        0,
        { originalError: error.message }
      )
    }

    if (error instanceof Error) {
      throw new ApiError(error.message)
    }

    throw new ApiError('An unexpected error occurred')
  }
}

export interface AffiliateLink {
  qrCodeId: number
  code: string
  url: string
  currentUses: number
  isActive: boolean
  expiry: string
}

export interface AffiliateSummary {
  affiliateId: number
  fullName: string
  mobileNumber: string
  affiliateCode: string
  revShareModel: 'PERCENTAGE' | 'FIXED_AMOUNT'
  commissionValue: number
  isActive: boolean
  canWithdraw: boolean
  links: AffiliateLink[]
  /** Checkout count on this event — one purchase of 3 tickets counts once. */
  transactions: number
  grossSales: number
  /** All states: available + allocated + already withdrawn. */
  commissionEarned: number
  /** Withdrawable slice for this event only. */
  availableBalance: number
}

export type DiscountType = 'PERCENTAGE' | 'FIXED_AMOUNT'

export interface PromoCode {
  id: number
  code: string
  /** Nairobi wall-clock time, no offset (LocalDateTime). */
  validFrom: string
  validUntil: string
  discountType: DiscountType
  discountValue: number
  scope: 'COMPANY' | 'EVENT' | 'TICKET'
  eventId: number | null
  companyId: number | null
  ticketId: number | null
  maxUses: number
  /** Counted when a checkout applies the code, before payment completes. */
  currentUses: number
  isActive: boolean
  createdAt: string
}

export interface FlashSale {
  id: number
  name: string
  isActive: boolean
  /** Nairobi wall-clock time, no offset (LocalDateTime). */
  startTime: string
  validUntil: string
  originalPrice: number
  salePrice: number
  maxQuantity: number
  /** Counted at checkout, before payment completes. */
  soldQuantity: number
  scope: 'EVENT' | 'TICKET'
  eventName: string | null
  ticketName: string | null
  /** Absent until the backend change that added it is deployed. */
  eventId?: number | null
  ticketId?: number | null
  createdAt: string
}

// API methods
export const api = {
  // Auth endpoints. Sign-in itself is a redirect to Keycloak (/api/auth/login).
  auth: {
    /**
     * Sends a one-time code to the signed-in user's own phone, which core asks
     * for before an event or ticket type is suspended or reactivated.
     */
    requestStepUpOtp: async () => {
      return apiRequest<{ message: string; status: boolean }>('/auth/step-up-otp', {
        method: 'POST',
      })
    },
  },

  // User endpoints
  user: {
    void: async (userId: number, requesterUserId: number) => {
      return apiRequest<{
        message: string
        status: boolean
      }>(`/user/void?userId=${userId}&requesterUserId=${requesterUserId}`, {
        method: 'PUT',
      })
    },
    create: async (userData: {
      fullName: string
      idNumber: string
      mobileNumber: string
      password: string
      emailAddress: string
      isExternal: boolean
      company: { id: number }
      roles: string
      canEditEvents?: boolean
    }, requesterUserId?: number) => {
      return apiRequest<{
        message: string
        status: boolean
        user?: {
          phoneNumber: string
          profile_type: string
          role: string
          is_active: boolean
          kycStatus: string
          company_id: number
          user_id: number
          company_name: string
          email: string
        }
      }>(`/user/create${requesterUserId ? `?requesterUserId=${requesterUserId}` : ''}`, {
        method: 'POST',
        body: JSON.stringify({ ...userData, emailAddress: normalizeEmail(userData.emailAddress) }),
      }, true) // Use proxy route
    },
    edit: async (
      userId: number,
      requesterUserId: number,
      userData: {
        fullName: string
        emailAddress: string
        mobileNumber: string
        idNumber?: string
        roles: string
        password?: string
        canEditEvents?: boolean
      }
    ) => {
      return apiRequest<{
        message: string
        status: boolean
        user?: any
      }>(`/user/edit?userId=${userId}&requesterUserId=${requesterUserId}`, {
        method: 'PUT',
        body: JSON.stringify(userData),
      })
    },
  },

  // Company endpoints
  company: {
    getSummary: async (companyId: number) => {
      return apiRequest<{
        summary: {
          totalFees: number
          totalTicketsSold: number
          totalEvents: number
          activeEvents: number
          totalRevenue: number
        }
        message: string
        status: boolean
      }>(`/company/summary?companyId=${companyId}`)
    },
    getUsers: async (companyId: number) => {
      return apiRequest<{
        users: Array<{
          id: number
          fullName: string
          idNumber: string
          mobileNumber: string
          emailAddress: string
          roles: string
          companyName: string
          kycStatus: string
          currency: string
          role: string | null
          active: boolean
          canEditEvents?: boolean
        }>
        message: string
        status: boolean
      }>(`/company/users?companyId=${companyId}`)
    },
    getEvents: async () => {
      return apiRequest<{
        message: string
        events: Array<{
          id: number
          eventName: string
          eventDescription: string
          eventPosterUrl: string
          eventCategoryId: number
          ticketSaleStartDate: string
          ticketSaleEndDate: string
          eventLocation: string
          eventStartDate: string
          eventEndDate: string
          isActive: boolean
          tickets: Array<{
            id: number
            ticketName: string
            ticketPrice: number
            quantityAvailable: number
            soldQuantity: number
            isActive: boolean
            ticketsToIssue: number
            isSoldOut: boolean
            ticketLimitPerPerson: number
            numberOfComplementary: number
            ticketSaleStartDate: string
            ticketSaleEndDate: string
            isFree: boolean
            ticketStatus: string
            createAt: string
            /** The ticket this one opens after (rollover), or null if it sells on its own dates. */
            rolloverFromTicketId?: number | null
          }>
          createdById: number
          companyId: number
          companyName: string
          comission: number
          category: string
          date: string
          time: string
          isFeatured: boolean
          price: number
          slug: string
          currency: string
        }>
      }>('/company/events', {
        method: 'GET',
      }, true) // Use proxy route
    },
    getAllEvents: async (companyId: number, page: number = 0, size: number = 300, includeDetails: boolean = false) => {
      const detailsParam = includeDetails ? '&includeDetails=true' : ''
      const response = await apiRequest<{
        data: {
          data: Array<{
            eventId: number
            eventName: string
            slug: string
            eventDescription: string
            eventPosterUrl: string
            eventCategory: string
            eventLocation: string
            ticketSaleStartDate: string
            ticketSaleEndDate: string
            eventStartDate: string
            eventEndDate: string
            active: boolean
            status: string
            companyId: number
            companyName: string
            totalTicketsSold: number
            totalRevenue: number
            totalPlatformFee: number
            analytics?: {
              dailySalesGraph: string
              currentWeekSales: number
              totalAttendees: number
              totalTicketTypes: number
            }
            ticketSummaries: Array<{
              ticketId: number
              ticketName: string
              totalTicketSaleBalance: number
              ticketPrice: number
              uniqueTicketCount: number
              ticketStatus: string
              originalTicketCount?: number
              ticketCount?: number
              paidTicketsSold?: number
              complementaryTicketsSold?: number
              /** Tickets issued per sale — 5 for a "group of 5", 1 otherwise. */
              ticketsToIssue?: number
              rolloverFromTicketId?: number | null
            }>
            detailedEvent?: {
              id: number
              eventName: string
              eventDescription: string
              eventPosterUrl: string
              eventCategoryId: number
              ticketSaleStartDate: string
              ticketSaleEndDate: string
              eventLocation: string
              eventStartDate: string
              eventEndDate: string
              isActive: boolean
              tickets: Array<{
                id: number
                ticketName: string
                ticketPrice: number
                quantityAvailable: number
                soldQuantity: number
                isActive: boolean
                ticketsToIssue: number
                isSoldOut: boolean
                ticketLimitPerPerson: number
                numberOfComplementary: number
                ticketSaleStartDate: string
                ticketSaleEndDate: string
                isFree: boolean
                ticketStatus: string
                createAt: string
                /** The ticket this one opens after (rollover), or null if it sells on its own dates. */
                rolloverFromTicketId?: number | null
              }>
              createdById: number
              companyId: number
              companyName: string
              comission: number
              category: string
              date: string
              time: string
              isFeatured: boolean
              price: number
              slug: string
              currency: string
            }
          }>
          page?: number
          size?: number
          totalElements?: number
          totalPages?: number
          hasNext?: boolean
          hasPrevious?: boolean
        }
        message: string
        status: boolean
      }>(`/admin/events/all?page=${page}&size=${size}&companyId=${companyId}${detailsParam}`, {
        method: 'GET',
      }, true)

      // Normalize the data to match the expected Event interface
      if (response.data && response.data.data) {
        const normalizedEvents = response.data.data.map(event => {
          // Use detailed event data if available, otherwise use summary data
          // Summaries carry the trustworthy figures; the detailed payload carries
          // configuration. Where both exist, take each from the side that knows
          // it rather than letting one overwrite the other — detailedEvent alone
          // has no revenue at all and a soldQuantity the platform never
          // increments, so preferring it wholesale loses every real count.
          const summaryById = new Map(
            (event.ticketSummaries ?? []).map(s => [s.ticketId, s])
          )
          const tickets = event.detailedEvent?.tickets
            ? event.detailedEvent.tickets.map(detailed => {
                const summary = summaryById.get(detailed.id)
                const paid = summary?.paidTicketsSold ?? 0
                return {
                  ...detailed,
                  // "Sold" means tickets people paid for. uniqueTicketCount
                  // includes complimentary issues, which earn nothing.
                  soldQuantity: paid,
                  quantityAvailable: summary?.ticketCount ?? detailed.quantityAvailable,
                  totalTicketSaleBalance: summary?.totalTicketSaleBalance ?? 0,
                  uniqueTicketCount: summary?.uniqueTicketCount ?? paid,
                  originalTicketCount: summary?.originalTicketCount,
                  ticketCount: summary?.ticketCount,
                  paidTicketsSold: paid,
                  complementaryTicketsSold: summary?.complementaryTicketsSold ?? 0,
                }
              })
            : event.ticketSummaries?.map(ticket => ({
            id: ticket.ticketId,
            ticketName: ticket.ticketName,
            ticketPrice: ticket.ticketPrice,
            // Remaining stock. Never fall back to the sold count: that reported
            // everything sold as though it were still on sale.
            quantityAvailable: ticket.ticketCount ?? 0,
            // Paid tickets only. uniqueTicketCount is paid plus complimentary.
            soldQuantity: ticket.paidTicketsSold
              ?? Math.max(0, (ticket.uniqueTicketCount ?? 0) - (ticket.complementaryTicketsSold ?? 0)),
            isActive: ticket.ticketStatus === 'ACTIVE',
            ticketsToIssue: ticket.ticketsToIssue ?? 1,
            isSoldOut: ticket.ticketStatus === 'SOLDOUT',
            ticketLimitPerPerson: 0,
            numberOfComplementary: 0,
            ticketSaleStartDate: event.ticketSaleStartDate,
            ticketSaleEndDate: event.ticketSaleEndDate,
            isFree: ticket.ticketPrice === 0,
            ticketStatus: ticket.ticketStatus || 'ACTIVE',
            createAt: new Date().toISOString(),
            totalTicketSaleBalance: ticket.totalTicketSaleBalance,
            uniqueTicketCount: ticket.uniqueTicketCount,
            originalTicketCount: ticket.originalTicketCount,
            ticketCount: ticket.ticketCount,
            paidTicketsSold: ticket.paidTicketsSold ?? 0,
            complementaryTicketsSold: ticket.complementaryTicketsSold ?? 0,
            rolloverFromTicketId: ticket.rolloverFromTicketId ?? null,
          })) || []

          return {
            id: event.eventId,
            eventName: event.eventName,
            eventDescription: event.eventDescription,
            eventPosterUrl: event.eventPosterUrl,
            eventCategoryId: event.detailedEvent?.eventCategoryId || 0,
            ticketSaleStartDate: event.ticketSaleStartDate,
            ticketSaleEndDate: event.ticketSaleEndDate,
            eventLocation: event.eventLocation,
            eventStartDate: event.eventStartDate,
            eventEndDate: event.eventEndDate,
            isActive: event.active,
            status: event.status,
            tickets,
            createdById: event.detailedEvent?.createdById || 0,
            companyId: event.companyId,
            companyName: event.companyName,
            comission: event.detailedEvent?.comission || 0,
            category: event.eventCategory,
            date: event.eventStartDate,
            time: new Date(event.eventStartDate).toLocaleTimeString(),
            isFeatured: event.detailedEvent?.isFeatured || false,
            price: event.ticketSummaries?.[0]?.ticketPrice || 0,
            slug: event.slug,
            currency: event.detailedEvent?.currency || 'KES',
            totalTicketsSold: event.totalTicketsSold,
            totalRevenue: event.totalRevenue,
            totalPlatformFee: event.totalPlatformFee,
            analytics: event.analytics,
            // Include detailedEvent for easy access to full data
            detailedEvent: event.detailedEvent,
          }
        })

        return {
          message: response.message || 'Events fetched successfully',
          events: normalizedEvents,
          pagination: response.data.page !== undefined ? {
            page: response.data.page,
            size: response.data.size || size,
            totalElements: response.data.totalElements || normalizedEvents.length,
            totalPages: response.data.totalPages || 1,
            hasNext: response.data.hasNext,
            hasPrevious: response.data.hasPrevious,
          } : undefined,
        }
      }

      return { message: 'No events found', events: [], pagination: undefined }
    },
    createEvent: async (eventData: {
      eventName: string
      eventDescription: string
      eventPosterUrl: string
      eventCategory: { id: number }
      ticketSaleStartDate: string
      ticketSaleEndDate: string
      eventLocation: string
      eventStartDate: string
      eventEndDate: string
      percentageComission: number
      users: { id: number }
      company: { id: number }
      slug: string
      currency: string
    }) => {
      return apiRequest<{
        message: string
        event_id?: number
        event?: {
          id: number
          eventName: string
          eventDescription: string
          eventPosterUrl: string
          eventLocation: string
          eventStartDate: string
          eventEndDate: string
          ticketSaleStartDate: string
          ticketSaleEndDate: string
          slug: string
          currency: string
        }
        status: boolean
      }>('/event/create', {
        method: 'POST',
        body: JSON.stringify(eventData),
      }, true)
    },
    createTicket: async (ticketData: {
      event: { id: number }
      ticketName: string
      ticketPrice: number
      quantityAvailable: number
      ticketsToIssue: number
      ticketLimitPerPerson: number
      numberOfComplementary: number
      ticketSaleStartDate: string
      ticketSaleEndDate: string
      isFree: boolean
      /** Keep this ticket off sale until that ticket is finished, then open it. */
      rolloverFromTicketId?: number | null
    }) => {
      return apiRequest<{
        message: string
        // The API returns the saved ticket in a one-element list.
        ticket?: Array<{
          id: number
          ticketName: string
          ticketPrice: number
          quantityAvailable: number
          ticketsToIssue: number
          ticketLimitPerPerson: number
          numberOfComplementary: number
          ticketSaleStartDate: string
          ticketSaleEndDate: string
          isFree: boolean
          ticketStatus?: string
          rolloverFromTicketId?: number | null
        }>
        status: boolean
      }>('/event/ticket/create', {
        method: 'POST',
        body: JSON.stringify(ticketData),
      }, true)
    },
    issueComplementary: async (complementaryData: {
      userId: number
      eventId: number
      customer: {
        mobile_number: string
        email: string
      }
      tickets: Array<{
        ticketId: number
        quantity: number
      }>
    }) => {
      return apiRequest<{
        message: string
        status: boolean
      }>('/event/issue/complementary', {
        method: 'POST',
        body: JSON.stringify(complementaryData),
      }, true)
    },
    getAttendees: async (eventId: number) => {
      return apiRequest<{
        attendees: Array<{
          firstName: string
          lastName: string
          mobileNumber: string
          ticketName: string
          ticketPrice: number
          ticketId: string
          ticketIdLong: number
          email: string
          ticketGroupCode: string
          lastTimeUpdated: string
          scannedBy: string | null
          issuedBy: string | null
          eventName: string
          purchaseTime: string
          customerTicketId: number
          transactionId: string
          scanned: boolean
          complementary: boolean
          /** What discounted the ticket at checkout; null at full price or before this was recorded. */
          promotionType?: 'PROMO_CODE' | 'FLASH_SALE' | 'DISCOUNT_LINK' | null
          /** Promo code, discount link code or flash sale name. */
          promotionCode?: string | null
          /** Price paid per purchased ticket. */
          paidPrice?: number | null
        }>
        message: string
        status: boolean
      }>(`/gl/event/attendees/list?eventId=${eventId}`, {
        method: 'GET',
      }, true)
    },
    /** Signup's company and owner in one request: both are created, or neither. */
    signup: async (data: {
      company: {
        companyName: string
        physicalAddress: string
        postalAddress: string
        phoneNumber: string
        emailAddress: string
        currency: string
        profileType: string
        billingAccountType?: string
        bio?: string
        profilePhoto?: string
        legalDocuments?: string
      }
      user: {
        fullName: string
        idNumber: string
        mobileNumber: string
        password: string
        emailAddress: string
        isExternal: boolean
      }
    }) => {
      return apiRequest<{
        message: string
        status: boolean
        company?: { id: number; companyName: string }
        user?: {
          user_id: number
          email: string
          phoneNumber: string
          company_id: number
          company_name: string
          role: string
        }
      }>('/company/signup', {
        method: 'POST',
        body: JSON.stringify(data),
      })
    },
    create: async (companyData: {
      companyName: string
      physicalAddress: string
      postalAddress: string
      phoneNumber: string
      emailAddress: string
      currency: string
      profileType: string
      billingAccountType?: string
      bio?: string
      profilePhoto?: string
      legalDocuments?: string
    }) => {
      return apiRequest<{
        message: string
        status: boolean
        company?: {
          id: number
          companyName: string
          physicalAddress: string
          postalAddress: string
          phoneNumber: string
          currency: string
          profileType: string
          emailAddress: string
          billingAccountType: string
          bio: string
          profilePhoto: string
          legalDocuments: string
          users: unknown[]
          events: unknown[]
          createdAt: string
          updatedAt: string
          active: boolean
        }
      }>('/company/create', {
        method: 'POST',
        body: JSON.stringify({ ...companyData, emailAddress: normalizeEmail(companyData.emailAddress) }),
      }, true) // Use proxy route
    },
  },

  // Event endpoints
  event: {
    getById: async (eventId: number) => {
      return apiRequest<{
        event: {
          id: number
          eventName: string
          eventDescription: string
          eventPosterUrl: string
          eventCategoryId: number
          ticketSaleStartDate: string
          ticketSaleEndDate: string
          eventLocation: string
          eventStartDate: string
          eventEndDate: string
          isActive: boolean
          tickets: Array<{
            id: number
            ticketName: string
            ticketPrice: number
            quantityAvailable: number
            soldQuantity: number
            isActive: boolean
            ticketsToIssue: number
            isSoldOut: boolean
            ticketLimitPerPerson: number
            numberOfComplementary: number
            ticketSaleStartDate: string
            ticketSaleEndDate: string
            isFree: boolean
            ticketStatus: string
            createAt: string
            /** The ticket this one opens after (rollover), or null if it sells on its own dates. */
            rolloverFromTicketId?: number | null
          }>
          createdById: number
          companyId: number
          companyName: string
          comission: number
          category: string
          date: string
          time: string
          isFeatured: boolean
          price: number
          slug: string
          currency: string
        }
        message: string
        status: boolean
      }>(`/event/get?eventId=${eventId}`, {
        method: 'GET',
      }, true) // Use proxy route
    },
    /** Whether no event uses this URL yet. The API checks again on save. */
    isSlugFree: async (slug: string) => {
      const response = await apiRequest<{ isValid: boolean; status: boolean; message: string }>(
        `/event/slug/validate?slug=${encodeURIComponent(slug)}`,
        { method: 'GET' },
        true
      )
      return response.isValid
    },
    update: async (eventId: number, eventData: Record<string, unknown>) => {
      return apiRequest<{
        message: string
        status: boolean
      }>(`/event/update?eventId=${eventId}`, {
        method: 'POST',
        body: JSON.stringify(eventData),
      }, true) // Use proxy route
    },
    toggleStatus: async (eventId: number, userId: number, data: { otp: string, eventStatus: string }) => {
      return apiRequest<{
        message: string
        status: boolean
      }>(`/event/status/toggle?eventId=${eventId}&userId=${userId}`, {
        method: 'POST',
        body: JSON.stringify(data),
      }, true)
    },
  },

  // Ticket endpoints
  ticket: {
    toggleStatus: async (ticketId: number, userId: number, data: { otp: string, ticketStatus: string }) => {
      return apiRequest<{
        message: string
        status: boolean
      }>(`/ticket/status/toggle?ticketId=${ticketId}&userId=${userId}`, {
        method: 'POST',
        body: JSON.stringify(data),
      }, true)
    },
    update: async (ticketId: number, ticketData: Record<string, unknown>) => {
      return apiRequest<{
        message: string
        status: boolean
      }>(`/ticket/update?ticketId=${ticketId}`, {
        method: 'POST',
        body: JSON.stringify(ticketData),
      }, true) // Use proxy route
    },
    purchase: async (purchaseData: {
      eventId: number
      amountDisplayed: number
      coupon_code?: string
      channel: 'mpesa' | 'card'
      customer: {
        mobile_number: string
        email: string
      }
      tickets: Array<{
        ticketId: number
        quantity: number
      }>
    }) => {
      return apiRequest<{
        message: string
        status: boolean
        data?: any
      }>(`/event/ticket/purchase`, {
        method: 'POST',
        body: JSON.stringify(purchaseData),
      }, true) // Use proxy route
    },
  },

  // Transactions endpoints
  transactions: {
    fetchDetailed: async (params: {
      id: number
      idType: 'company' | 'event' | 'user'
      transactionType?: string
      page?: number
      size?: number
    }) => {
      return apiRequest<{
        data: {
          data: Array<{
            id: number
            companyId: number
            event: {
              id: number
              eventName: string
              eventDescription: string
              eventPosterUrl: string
              eventCategoryId: number
              ticketSaleStartDate: string
              ticketSaleEndDate: string
              eventLocation: string
              eventStartDate: string
              eventEndDate: string
              isActive: boolean
              createdById: number
              companyName: string
              comission: number
              category: string
              date: string
              time: string
              isFeatured: boolean
              price: number
              slug: string
              currency: string
            }
            ticket: {
              id: number
              ticketName: string
              ticketPrice: number
              quantityAvailable: number
              soldQuantity: number
              isActive: boolean
              ticketsToIssue: number
              isSoldOut: boolean
              ticketLimitPerPerson: number
              numberOfComplementary: number
              ticketSaleStartDate: string
              ticketSaleEndDate: string
              isFree: boolean
              ticketStatus: string
              createAt: string
              /** The ticket this one opens after (rollover), or null if it sells on its own dates. */
              rolloverFromTicketId?: number | null
            }
            buyer: {
              id: number
              email: string | null
              mobileNumber: string
              firstName: string | null
              lastName: string | null
              createdAt: string
            }
            barcode: string
            transactionId: string
            transactionType: string
            transactionAmount: number
            cashAccountBalance: number
            ticketSaleBalance: number
            platformFee: number
            createdAt: string
          }>
          page: number
          size: number
          totalElements: number
          totalPages: number
          hasNext: boolean
          hasPrevious: boolean
        }
        stats: {
          ticketsSold: number
          platformLiability: number
          totalSales: number
        }
        message: string
        status: boolean
      }>('/transactions/detailed', {
        method: 'POST',
        body: JSON.stringify({
          id: params.id,
          idType: params.idType,
          transactionType: params.transactionType || 'TICKET_SALE',
          page: params.page || 0,
          size: params.size || 50,
        }),
      }, true) // Use proxy route
    },
  },

  // Treasury: balance, withdrawals and withdrawal requests. The company is
  // always the signed-in user's (the API route adds it).
  wallet: {
    get: async () => {
      return apiRequest<{
        status: boolean
        message?: string
        wallet: { balance: number; currency: string }
        canRequest: boolean
        withdrawals: WithdrawalRecord[]
      }>('/wallet', { method: 'GET' })
    },
    /**
     * First call answers 428 (thrown as ApiError; `response` carries
     * stepUpChallengeId and expiresIn). Repeat with stepUpChallengeId and
     * stepUpCode to place the request.
     */
    withdraw: async (data: WithdrawalRequest) => {
      return apiRequest<{
        status: boolean
        message: string
        transactionReference?: string
      }>('/wallet/withdraw', {
        method: 'POST',
        body: JSON.stringify(data),
      })
    },
  },

  // Affiliate admin endpoints
  // `userId` is always the acting company owner / organizer, never the affiliate.
  affiliates: {
    onboard: async (data: {
      userId: number
      fullName: string
      mobileNumber: string
      eventId: number
      revShareModels?: 'PERCENTAGE' | 'FIXED_AMOUNT'
      revShare?: number
      canWithdraw?: boolean
      affiliateCode?: string
    }) => {
      return apiRequest<{
        status: boolean
        message: string
        affiliate_id?: number
        affiliate_code?: string
        mobile_number?: string
        link?: AffiliateLink
      }>('/affiliates/admin/onboard', {
        method: 'POST',
        body: JSON.stringify(data),
      }, true)
    },
    // Issues a link for an affiliate you already have, on another event.
    linkToEvent: async (userId: number, affiliateId: number, eventId: number) => {
      return apiRequest<{
        status: boolean
        message: string
        link?: AffiliateLink
      }>(`/affiliates/admin/link?userId=${userId}&affiliateId=${affiliateId}&eventId=${eventId}`, {
        method: 'GET',
      }, true)
    },
    getEventAffiliates: async (userId: number, eventId: number) => {
      return apiRequest<{
        status: boolean
        message: string
        event_id: number
        event_name: string
        affiliates: AffiliateSummary[]
        total_transactions: number
        total_sales: number
        total_commission: number
      }>(`/affiliates/admin/event?userId=${userId}&eventId=${eventId}`, {
        method: 'GET',
      }, true)
    },
    // Sets the commission value and the active flag together — always pass
    // isActive deliberately, `false` deactivates the affiliate.
    // revShareModel is optional: pass it only to switch the affiliate between
    // PERCENTAGE and FIXED_AMOUNT. Omitted, the existing model is kept.
    adjustRevShare: async (
      affiliateId: number,
      revShare: number,
      isActive: boolean,
      revShareModel?: 'PERCENTAGE' | 'FIXED_AMOUNT',
    ) => {
      const model = revShareModel ? `&revShareModel=${revShareModel}` : ''
      return apiRequest<{
        status: boolean
        message: string
      }>(`/affiliates/adjust/revshare?affiliateId=${affiliateId}&revShare=${revShare}&isActive=${isActive}${model}`, {
        method: 'GET',
      }, true)
    },
    // Omit eventId to deactivate the affiliate everywhere. Never a hard delete.
    remove: async (userId: number, affiliateId: number, eventId?: number) => {
      const eventParam = eventId !== undefined ? `&eventId=${eventId}` : ''
      return apiRequest<{
        status: boolean
        message: string
        links_disabled?: number
      }>(`/affiliates/admin/remove?userId=${userId}&affiliateId=${affiliateId}${eventParam}`, {
        method: 'DELETE',
      }, true)
    },
  },

  // Promo code endpoints. `userId` is the acting organizer.
  promoCodes: {
    list: async (userId: number, companyId: number) => {
      return apiRequest<{
        status: boolean
        message: string
        promocodes: PromoCode[]
      }>(`/promocodes/list?companyId=${companyId}&userId=${userId}`, {
        method: 'GET',
      }, true)
    },
    // Pass promoCode for one named code, or numberOfPromoCodes to generate a batch.
    create: async (data: {
      userId: number
      companyId: number
      scope: 'COMPANY' | 'EVENT' | 'TICKET'
      eventId?: number
      ticketId?: number
      discountType: DiscountType
      discountValue: number
      validFrom: string
      validUntil: string
      maxUses: number
      promoCode?: string
      numberOfPromoCodes?: number
    }) => {
      return apiRequest<{
        status: boolean
        message: string
        codes?: string[]
      }>('/promocodes/create', {
        method: 'POST',
        body: JSON.stringify(data),
      }, true)
    },
    toggle: async (userId: number, id: number) => {
      return apiRequest<{
        status: boolean
        message: string
        isActive?: boolean
      }>(`/promocodes/toggle?id=${id}&userId=${userId}`, {
        method: 'GET',
      }, true)
    },
  },

  // Flash sale endpoints. `userId` is the acting organizer.
  flashSales: {
    list: async (userId: number, companyId: number) => {
      return apiRequest<{
        status: boolean
        message: string
        flashSales: FlashSale[]
      }>(`/flashsale/list?companyId=${companyId}&userId=${userId}`, {
        method: 'GET',
      }, true)
    },
    create: async (data: {
      userId: number
      flashSaleName: string
      eventId: number
      ticketId: number
      salePrice: number
      startTime: string
      endTime: string
      maxQuantity: number
    }) => {
      return apiRequest<{
        status: boolean
        message: string
      }>('/flashsale/create', {
        method: 'POST',
        body: JSON.stringify(data),
      }, true)
    },
    update: async (id: number, data: {
      userId: number
      flashSaleName: string
      salePrice: number
      startTime: string
      endTime: string
      maxQuantity: number
    }) => {
      return apiRequest<{
        status: boolean
        message: string
      }>(`/flashsale/update?id=${id}`, {
        method: 'POST',
        body: JSON.stringify(data),
      }, true)
    },
    toggle: async (userId: number, id: number) => {
      return apiRequest<{
        status: boolean
        message: string
        isActive?: boolean
      }>(`/flashsale/toggle?id=${id}&userId=${userId}`, {
        method: 'GET',
      }, true)
    },
  },

  // Scanner endpoints
  scanner: {
    scan: async (scanData: {
      userId: number
      eventId: number
      barcode: string
    }) => {
      return apiRequest<{
        ticket: {
          id: number
          ticketName: string
          ticketPrice: number
          barcode: string
          ticketGroupCode: string
          customerMobile: string
          isComplementary: boolean
          status: string
          createdAt: string
        } | Array<{
          id: number
          ticketName: string
          ticketPrice: number
          barcode: string
          ticketGroupCode: string
          customerMobile: string
          isComplementary: boolean
          status: string
          createdAt: string
        }>
        message?: string
        error?: string
        status: boolean
        // Set when the same account redeemed this ticket moments ago: the server answers
        // status true for a retried request, but at the door it means the ticket is used.
        repeatScan?: boolean
        secondsSinceScan?: number
      }>('/scanner/scan', {
        method: 'POST',
        body: JSON.stringify(scanData),
      }, true) // Use proxy route
    },
    getGroupTickets: async (ticketGroup: string) => {
      return apiRequest<{
        tickets: Array<{
          id: number
          ticketName: string
          ticketPrice: number
          barcode: string
          ticketGroupCode: string
          customerMobile: string
          isComplementary: boolean
          status: string
          createdAt: string
        }>
        posterUrl: string
        ticketPrice: number
        event: string
        status: boolean
      }>(`/ticket/group?ticketGroup=${ticketGroup}`, {
        method: 'GET',
      }, true) // Use proxy route
    },
  },

  // Gate scanner accounts of the signed-in owner's company. The routes take the
  // company from the signed session cookie, so none of these send it.
  scanners: {
    list: async () =>
      apiRequest<{ status: boolean; message?: string; scanners: GateScanner[] }>('/scanners', { method: 'GET' }, true),
    create: async (data: { name: string; phone: string; password: string; eventId: number | null }) =>
      apiRequest<GateScanner & { status: boolean; message?: string }>('/scanners', {
        method: 'POST',
        body: JSON.stringify(data),
      }, true),
    attach: async (id: number, eventId: number | null) =>
      apiRequest<GateScanner & { status: boolean; message?: string }>(`/scanners/${id}/attach`, {
        method: 'POST',
        body: JSON.stringify({ eventId }),
      }, true),
    setPassword: async (id: number, password: string) =>
      apiRequest<GateScanner & { status: boolean; message?: string }>(`/scanners/${id}/password`, {
        method: 'POST',
        body: JSON.stringify({ password }),
      }, true),
    setActive: async (id: number, active: boolean) =>
      apiRequest<GateScanner & { status: boolean; message?: string }>(`/scanners/${id}/active`, {
        method: 'POST',
        body: JSON.stringify({ active }),
      }, true),
    events: async () =>
      apiRequest<{ status: boolean; message?: string; events: GateScannerEvent[] }>('/scanners/events', { method: 'GET' }, true),
    checkins: async (eventId: number) =>
      apiRequest<{ status: boolean; message?: string; checkins: GateCheckin[] }>(
        `/scanners/checkins?eventId=${eventId}`,
        { method: 'GET' },
        true
      ),
  },
}

/** Door staff who sign in to the gate app with a phone number and password, attached to one event at a time. */
export interface GateScanner {
  id: number
  name: string
  phone: string
  companyId: number
  companyName: string | null
  eventId: number | null
  eventName: string | null
  active: boolean
  lastLoginAt: string | null
  createdAt: string
  /** Phones signed in as this scanner right now */
  phones: number
  /** Tickets they have let in */
  admitted: number
}

/** An event a scanner can be attached to: not closed and not over. */
export interface GateScannerEvent {
  id: number
  eventName: string
  status: string
  startDate: string | null
}

export interface GateCheckin {
  ticketId: number
  barcode: string
  orderCode: string
  ticketName: string
  holderName: string | null
  holderPhone: string | null
  scannedAt: string
  gate: string | null
  /** H live, B synced after an outage, S by SMS, L found by search */
  channel: string | null
  scannedByName: string | null
  scannedByPhone: string | null
  /** A photo the scanner took of the code, kept until shortly after the event */
  photoId: number | null
}

