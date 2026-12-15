import { createBrowserRouter, Navigate, redirect } from 'react-router-dom';
import { SharedReview } from "./components/DraftReview";
import App from './App';
import ProtectedRoute from './auth/ProtectedRoute';
import Home from './routes/Home';
import SignIn from './routes/SignIn';
import SignUp from './routes/SignUp';
import ForgotPassword from './routes/ForgotPassword';
import Campaigns from './routes/Campaigns';
import CampaignDetail from './routes/CampaignDetail';
import CampaignReport from './routes/CampaignReport';
import Vendors from './routes/Vendors';
import VendorDetail from './routes/VendorDetail';
import VendorNew from './routes/VendorNew';
import VendorEdit from './routes/VendorEdit';
import Revenue from './routes/Revenue';
import Insights from './routes/Insights';
import Content from './routes/Content';
import ContentDetail from './routes/ContentDetail';
import Calendar from './routes/Calendar';
import Compose from './routes/Compose';
import ContentRadar from './routes/ContentRadar';
import MediaKit from './routes/MediaKit';
import Profile from './routes/Profile';
import Settings from './routes/Settings';
import RouteError, { NotFound } from './routes/RouteError';

export const router = createBrowserRouter([
  { path: "/review/:campaignId/:token", element: <SharedReview /> },
  {
    path: '/signin',
    element: <SignIn />,
  },
  {
    path: '/signup',
    element: <SignUp />,
  },
  {
    path: '/forgot-password',
    element: <ForgotPassword />,
  },
  {
    // Sponsor-facing print report. Sits outside the App shell so the
    // nav header / sign-out button don't show up in the printed PDF.
    path: '/campaigns/:campaignId/report',
    element: (
      <ProtectedRoute>
        <CampaignReport />
      </ProtectedRoute>
    ),
    errorElement: <RouteError />,
  },
  {
    path: '/',
    element: (
      <ProtectedRoute>
        <App />
      </ProtectedRoute>
    ),
    errorElement: <RouteError />,
    children: [
      {
        // Pathless so a crashing page renders inside the shell, nav included.
        errorElement: <RouteError />,
        children: [
      { index: true, element: <Home /> },
      { path: 'campaigns', element: <Campaigns /> },
      { path: 'campaigns/:campaignId', element: <CampaignDetail /> },
      { path: 'vendors', element: <Vendors /> },
      { path: 'vendors/new', element: <VendorNew /> },
      { path: 'vendors/:vendorId', element: <VendorDetail /> },
      { path: 'vendors/:vendorId/edit', element: <VendorEdit /> },
      { path: 'revenue', element: <Revenue /> },
      { path: 'insights', element: <Insights /> },
      // The standalone Blogs catalog is retired — blogs are now part of the
      // unified Content hub. Redirect legacy links so old bookmarks still land
      // (a blog's id is its content id, and GET /content/:id falls back to a
      // legacy blog row, so the target always resolves).
      { path: 'blogs', loader: () => redirect('/content') },
      { path: 'blogs/:blogId', loader: ({ params }) => redirect(`/content/${params.blogId}`) },
      { path: 'content', element: <Content /> },
      { path: 'content/:contentId', element: <ContentDetail /> },
      { path: 'calendar', element: <Calendar /> },
      // The standalone Ask page is retired in favor of the app-wide chat
      // widget (mounted in the App shell). Redirect old links to the home
      // page, where the assistant is one click away.
      { path: 'ask', loader: () => redirect('/') },
      { path: 'compose', element: <Compose /> },
      // Voice lives in Settings now; old links still land on it.
      { path: 'voice', element: <Navigate to="/settings?tab=voice" replace /> },
      { path: 'content-radar', element: <ContentRadar /> },
      { path: 'media-kit', element: <MediaKit /> },
      { path: 'profile', element: <Profile /> },
      { path: 'settings', element: <Settings /> },
      { path: '*', element: <NotFound /> },
        ],
      },
    ],
  },
]);
