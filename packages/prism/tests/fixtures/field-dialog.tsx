import { useRef } from 'react';
import { createRoot } from 'react-dom/client';
import { FormProvider, useForm } from 'react-hook-form';
import Dialog from '@mui/material/Dialog';
import DialogContent from '@mui/material/DialogContent';
import DialogTitle from '@mui/material/DialogTitle';
import Stack from '@mui/material/Stack';
import { FieldAutocomplete } from '../../src/components/field/field-autocomplete.js';

const countries = [
  { value: 'au', label: 'Australia' },
  { value: 'br', label: 'Brazil' },
  { value: 'ca', label: 'Canada' },
  { value: 'cl', label: 'Chile' },
  { value: 'eg', label: 'Egypt' },
  { value: 'fi', label: 'Finland' },
  { value: 'fr', label: 'France' },
  { value: 'de', label: 'Germany' },
  { value: 'in', label: 'India' },
  { value: 'jp', label: 'Japan' },
];

function AddressDialog() {
  const form = useForm({ defaultValues: { shipping: '', billing: '' } });
  const paper = useRef<HTMLDivElement>(null);
  return (
    <FormProvider {...form}>
      <Dialog open fullScreen slotProps={{ paper: { ref: paper } }}>
        <DialogTitle>Address</DialogTitle>
        <DialogContent dividers>
          <Stack spacing={2}>
            <FieldAutocomplete name="shipping" label="Shipping country" options={countries} disablePortal />
            <FieldAutocomplete
              name="billing"
              label="Billing country"
              options={countries}
              slotProps={{ popper: { container: () => paper.current } }}
            />
            <output aria-label="Shipping code">{form.watch('shipping')}</output>
            <output aria-label="Billing code">{form.watch('billing')}</output>
          </Stack>
        </DialogContent>
      </Dialog>
    </FormProvider>
  );
}

createRoot(document.querySelector('main')!).render(<AddressDialog />);
