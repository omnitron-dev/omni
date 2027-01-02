import { createRoot } from 'react-dom/client';
import { FormProvider, useForm } from 'react-hook-form';
import { FieldUploadBox } from '../../src/components/field/field-upload.js';

function PictureForm() {
  const form = useForm<{ picture: File | null }>({ defaultValues: { picture: null } });
  return (
    <FormProvider {...form}>
      <FieldUploadBox name="picture" accept={{ 'image/png': [] }} />
      <output>{form.watch('picture')?.name ?? 'Empty'}</output>
      <button type="button" onClick={() => form.reset({ picture: null })}>Clear</button>
    </FormProvider>
  );
}

createRoot(document.querySelector('main')!).render(<PictureForm />);
