/** The duplicate rules live in shared/ so the app and the API (POST /invoices/:id/duplicate) copy invoices the same way. */
export { duplicateInvoiceData } from '../../shared/duplicateInvoice';
