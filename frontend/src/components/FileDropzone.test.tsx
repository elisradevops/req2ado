import { describe, it, expect, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { FileDropzone } from './FileDropzone';
import { fileTypeGroups, fileTypeLabel } from './FileTypeIcon';
import { JOB_FILE_TYPE_LABELS } from '../utils/extension';

describe('FileDropzone', () => {
  it('calls onFileSelected when a file is chosen via the input', async () => {
    const onFileSelected = vi.fn();
    render(<FileDropzone onFileSelected={onFileSelected} />);
    const file = new File(['content'], 'req.docx', { type: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' });
    const input = screen.getByLabelText(/upload/i) as HTMLInputElement;
    await userEvent.upload(input, file);
    expect(onFileSelected).toHaveBeenCalledWith(file);
  });

  it('offers every file type a job can be made from in the picker', () => {
    render(<FileDropzone onFileSelected={vi.fn()} />);

    const accept = (screen.getByLabelText(/upload/i) as HTMLInputElement).accept.split(',');
    expect(accept).toEqual(expect.arrayContaining(['.doc', '.xls', '.csv', '.docx', '.xlsx', '.pdf']));
  });

  it('shows the accepted types by group under the box, naming every extension it takes', () => {
    const { container } = render(<FileDropzone onFileSelected={vi.fn()} />);
    const legend = screen.getByRole('list', { name: 'File types you can drop' });
    expect(within(legend).getAllByRole('listitem')).toHaveLength(fileTypeGroups(JOB_FILE_TYPE_LABELS).length);
    expect(container.querySelector('.file-fan')).toHaveAttribute('aria-hidden', 'true');
    for (const extension of JOB_FILE_TYPE_LABELS) expect(legend).toHaveTextContent(`.${extension}`);
  });

  it.each([['doc', 'DOC'], ['xls', 'XLS'], ['csv', 'CSV']])('gives .%s its own label and icon, not the neutral fallback', (extension, label) => {
    expect(fileTypeLabel(extension)).toBe(label);
  });
});


// Plan S7 (D5): one configured upload limit, served by the server, stated by the drop box and checked before a file is sent.
describe('FileDropzone: the server upload limit', () => {
  it('states the limit and refuses a larger file before sending it, saying why', async () => {
    const { render, screen } = await import('@testing-library/react');
    const userEvent = (await import('@testing-library/user-event')).default;
    const { FileDropzone } = await import('./FileDropzone');
    const onFileSelected = vi.fn();
    render(<FileDropzone onFileSelected={onFileSelected} maxBytes={25 * 1024 * 1024} />);
    expect(screen.getByText('· up to 25 MB')).toBeInTheDocument();
    const big = new File(['x'], 'big.pdf');
    Object.defineProperty(big, 'size', { value: 30 * 1024 * 1024 });
    await userEvent.upload(screen.getByLabelText('Upload requirements document'), big);
    expect(onFileSelected).not.toHaveBeenCalled();
    expect(screen.getByTestId('file-too-large')).toHaveTextContent('big.pdf is 30 MB; files up to 25 MB can be used. Nothing was uploaded.');
    await userEvent.upload(screen.getByLabelText('Upload requirements document'), new File(['x'], 'small.pdf'));
    expect(onFileSelected).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('file-too-large')).toBeNull();
  });

  it('states no size when the limit is unknown (the server still decides)', async () => {
    const { render, screen } = await import('@testing-library/react');
    const { FileDropzone } = await import('./FileDropzone');
    render(<FileDropzone onFileSelected={vi.fn()} />);
    expect(screen.queryByText(/up to/)).toBeNull();
  });
});
